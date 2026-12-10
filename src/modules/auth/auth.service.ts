import {
  BadRequestException,
  ConflictException,
  HttpException,
  HttpStatus,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import * as bcrypt from 'bcrypt';
import {
  ChangePasswordDto,
  ForgotPasswordDto,
  LoginDto,
  RefreshTokenDto,
  RegisterDto,
  ResetPasswordDto,
} from './dto/auth.dto';
import { generateCode } from 'src/common/utils/generateCode';
import { assertPasswordStrength } from 'src/common/utils/password';
import { TERMS_VERSION } from 'src/common/constants/terms';
import { JwtService } from '@nestjs/jwt';
import { LogsService } from 'src/infra/logs/logs.service';
import { MailService } from 'src/infra/mail/mail.service';
import { PrismaService } from 'src/infra/prisma/prisma.service';
import { Role, User } from '@prisma/client';

const MAX_RESET_ATTEMPTS = 5;
const CODE_TTL_MS = 10 * 60 * 1000;
const RESEND_COOLDOWN_MS = 60 * 1000;
const MAX_CODE_SENDS = 5;
const SEND_WINDOW_MS = 60 * 60 * 1000;
const REFRESH_TOKEN_EXPIRES_IN = '5d';
const SESSION_EXPIRED = 'Sessão expirada. Faça login novamente.';

@Injectable()
export class AuthService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly jwt: JwtService,
    private readonly logs: LogsService,
    private readonly mail: MailService,
  ) {}

  async loginUser(data: LoginDto) {
    const email = data.email;
    const message = 'Usuário ou senha inválidos';

    const user = await this.prisma.user.findUnique({ where: { email } });
    if (!user) {
      throw new UnauthorizedException(message);
    }

    if (!user.password) {
      throw new UnauthorizedException(
        'É necessário solicitar o reset de senha.',
      );
    }

    if (user.anonymizedAt) {
      throw new UnauthorizedException(
        'Entre em contato com o time de suporte, seu usuário se encontra excluido.',
      );
    }

    const invalid = !(await bcrypt.compare(data.password, user.password));

    if (invalid) {
      throw new UnauthorizedException(message);
    }

    await this.logs.audit('User login', user.id);

    return {
      ...this.issueTokens(user),
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        role: user.role,
        registrationNumber: user.registrationNumber,
        termsAcceptedAt: user.termsAcceptedAt,
        termsVersion: user.termsVersion,
        requiresTermsAcceptance: user.termsVersion !== TERMS_VERSION,
      },
    };
  }

  async refresh(data: RefreshTokenDto) {
    let payload: { id: string; type?: string; tokenVersion?: number };
    try {
      payload = await this.jwt.verifyAsync(data.refreshToken);
    } catch {
      throw new UnauthorizedException(SESSION_EXPIRED);
    }

    if (payload.type !== 'refresh') {
      throw new UnauthorizedException(SESSION_EXPIRED);
    }

    const user = await this.prisma.user.findUnique({
      where: { id: payload.id },
    });

    if (
      !user ||
      user.anonymizedAt ||
      user.tokenVersion !== payload.tokenVersion
    ) {
      throw new UnauthorizedException(SESSION_EXPIRED);
    }

    return { accessToken: this.jwt.sign(this.tokenPayload(user)) };
  }

  private tokenPayload(user: User) {
    return {
      id: user.id,
      email: user.email,
      role: user.role,
      tokenVersion: user.tokenVersion,
    };
  }

  private issueTokens(user: User) {
    const payload = this.tokenPayload(user);
    return {
      accessToken: this.jwt.sign(payload),
      refreshToken: this.jwt.sign(
        { ...payload, type: 'refresh' },
        { expiresIn: REFRESH_TOKEN_EXPIRES_IN },
      ),
    };
  }

  async forgotPassword(body: ForgotPasswordDto) {
    const email = body.email;
    const user = await this.prisma.user.findUnique({ where: { email } });
    const resetCode = generateCode();
    const resetCodeHashed = await bcrypt.hash(resetCode, 10);
    const expiresAt = new Date(Date.now() + CODE_TTL_MS);

    const message =
      'Se o e-mail existir, enviaremos um código para redefinir a senha.';

    if (!user || user.anonymizedAt) {
      return { message };
    }

    const current = await this.prisma.passwordResetToken.findUnique({
      where: { userId: user.id },
    });
    const sinceLastSend = current
      ? Date.now() - (current.expiresAt.getTime() - CODE_TTL_MS)
      : Infinity;

    if (sinceLastSend < RESEND_COOLDOWN_MS) {
      throw new HttpException(
        'Aguarde 1 minuto para solicitar um novo código.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    const sendCount =
      current && !current.usedAt && sinceLastSend < SEND_WINDOW_MS
        ? current.sendCount
        : 0;

    if (sendCount >= MAX_CODE_SENDS) {
      throw new HttpException(
        'Limite de 5 códigos atingido. Tente novamente em 1 hora.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    await this.logs.audit('Forgot password', user.id);

    await this.mail.sendPasswordReset(body.email, resetCode, expiresAt);

    await this.prisma.passwordResetToken.upsert({
      where: { userId: user.id },
      create: {
        userId: user.id,
        code: resetCodeHashed,
        expiresAt,
        usedAt: null,
        sendCount: 1,
      },
      update: {
        code: resetCodeHashed,
        attempts: 0,
        expiresAt,
        usedAt: null,
        sendCount: sendCount + 1,
      },
    });
    return { message };
  }

  async resetPassword(data: ResetPasswordDto) {
    const email = data.email;
    const user = await this.prisma.user.findUnique({ where: { email } });

    const errorMessage = 'Código inválido ou expirado';

    if (!user || user.anonymizedAt) {
      throw new UnauthorizedException(errorMessage);
    }

    const token = await this.prisma.passwordResetToken.findUnique({
      where: { userId: user.id },
    });

    if (
      !token ||
      token.expiresAt <= new Date() ||
      token.usedAt ||
      token.attempts >= MAX_RESET_ATTEMPTS
    ) {
      throw new UnauthorizedException(errorMessage);
    }

    const validCode = await bcrypt.compare(data.code, token.code);

    if (!validCode) {
      await this.prisma.passwordResetToken.update({
        where: { userId: user.id },
        data: { attempts: { increment: 1 } },
      });
      throw new UnauthorizedException(errorMessage);
    }

    assertPasswordStrength(data.newPassword);

    const needsTerms =
      !user.termsAcceptedAt || user.termsVersion !== TERMS_VERSION;

    if (needsTerms && data.acceptTerms !== true) {
      throw new BadRequestException(
        'É necessário aceitar os Termos de Uso e a Política de Privacidade.',
      );
    }

    const passwordHash = await bcrypt.hash(data.newPassword, 10);

    try {
      await this.prisma.user.update({
        where: { id: user.id },
        data: {
          password: passwordHash,
          tokenVersion: { increment: 1 },
          ...(needsTerms
            ? { termsAcceptedAt: new Date(), termsVersion: TERMS_VERSION }
            : {}),
        },
      });

      await this.prisma.passwordResetToken.update({
        where: { userId: user.id },
        data: { usedAt: new Date() },
      });
    } catch {
      throw new BadRequestException('Ocorreu um erro ao atualizar a senha');
    }

    if (needsTerms) {
      await this.logs.audit(
        `Accept terms on password reset (v${TERMS_VERSION})`,
        user.id,
      );
    }

    await this.logs.audit('Reset password', user.id);

    return { message: 'Senha redefinida com sucesso.' };
  }

  async changePassword(req: any, data: ChangePasswordDto) {
    const email = req.user.email;
    const user = await this.prisma.user.findUnique({ where: { email } });

    const errorMessage = 'Não foi possível alterar a senha';

    if (!user || !user.password || user.anonymizedAt) {
      throw new UnauthorizedException(errorMessage);
    }

    const samePassword = await bcrypt.compare(
      data.actualPassword,
      user.password,
    );

    if (!samePassword) {
      throw new BadRequestException(errorMessage);
    }

    assertPasswordStrength(data.newPassword);

    if (data.newPassword === data.actualPassword) {
      throw new BadRequestException(
        'A nova senha deve ser diferente da atual.',
      );
    }

    const hashedPassword = await bcrypt.hash(data.newPassword, 10);

    const updated = await this.prisma.user.update({
      where: { id: user.id },
      data: { password: hashedPassword, tokenVersion: { increment: 1 } },
    });

    await this.logs.audit('Change password', user.id);

    return {
      message: 'Senha redefinida com sucesso.',
      ...this.issueTokens(updated),
    };
  }

  async registerUser(data: RegisterDto) {
    const email = data.email;
    const hasUser = await this.prisma.user.findUnique({ where: { email } });

    if (hasUser) {
      throw new ConflictException('Usuário já possui conta cadastrada');
    }

    if (data.role !== Role.STUDENT) {
      throw new BadRequestException('Perfil de acesso não permitido');
    }

    assertPasswordStrength(data.password);

    const hashPassword = await bcrypt.hash(data.password, 10);

    const userCreated = await this.prisma.user.create({
      data: {
        email: data.email,
        name: data.name,
        role: data.role,
        password: hashPassword,
        termsAcceptedAt: new Date(),
        termsVersion: TERMS_VERSION,
      },
    });

    await this.logs.audit(
      `Accept terms on register (v${TERMS_VERSION})`,
      userCreated.id,
    );

    return {
      user: {
        name: userCreated.name,
        email: userCreated.email,
        id: userCreated.id,
      },
    };
  }

  async acceptTerms(loggedUser: { id: string }) {
    const user = await this.prisma.user.findUnique({
      where: { id: loggedUser.id },
    });

    if (!user || user.anonymizedAt) {
      throw new UnauthorizedException('Usuário não encontrado');
    }

    if (user.termsAcceptedAt && user.termsVersion === TERMS_VERSION) {
      return {
        termsAcceptedAt: user.termsAcceptedAt,
        termsVersion: user.termsVersion,
      };
    }

    const updated = await this.prisma.user.update({
      where: { id: user.id },
      data: { termsAcceptedAt: new Date(), termsVersion: TERMS_VERSION },
      select: { termsAcceptedAt: true, termsVersion: true },
    });

    await this.logs.audit(
      user.termsAcceptedAt
        ? `Accept terms update (v${TERMS_VERSION})`
        : `Accept terms on first access (v${TERMS_VERSION})`,
      user.id,
    );

    return updated;
  }

  async me(loggedUser: { email: string; id: string }) {
    const user = await this.prisma.user.findUnique({
      where: { id: loggedUser.id },
      select: {
        id: true,
        name: true,
        email: true,
        role: true,
        registrationNumber: true,
        termsAcceptedAt: true,
        termsVersion: true,
        password: false,
      },
    });

    if (!user) {
      throw new UnauthorizedException('Usuário não encontrado');
    }

    return {
      ...user,
      requiresTermsAcceptance: user.termsVersion !== TERMS_VERSION,
    };
  }

  async exportMe(actualUser: { id: string }) {
    const assignment = {
      select: {
        createdAt: true,
        endedAt: true,
        class: { select: { name: true, subject: { select: { name: true } } } },
      },
    };

    const user = await this.prisma.user.findUnique({
      where: { id: actualUser.id },
      select: {
        id: true,
        name: true,
        email: true,
        role: true,
        registrationNumber: true,
        createdAt: true,
        termsAcceptedAt: true,
        termsVersion: true,
        studentAssignments: assignment,
        teacherAssignments: assignment,
        sessions: {
          select: {
            status: true,
            startedAt: true,
            finishedAt: true,
            score: true,
            exam: { select: { title: true } },
            answers: {
              select: {
                content: true,
                isCorrect: true,
                score: true,
                gradeStatus: true,
                teacherFeedback: true,
                examQuestion: {
                  select: { question: { select: { statement: true } } },
                },
              },
            },
            events: { select: { type: true, createdAt: true } },
          },
        },
      },
    });

    if (!user) {
      throw new UnauthorizedException('Usuário não encontrado');
    }

    await this.logs.audit('Export user data ', user.id);

    return { exportedAt: new Date(), ...user };
  }
}
