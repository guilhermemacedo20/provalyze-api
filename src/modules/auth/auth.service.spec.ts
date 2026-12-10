import { BadRequestException, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import * as bcrypt from 'bcrypt';
import { PrismaService } from 'src/infra/prisma/prisma.service';
import { prismaMock } from 'src/test/mocks/prisma.mock';
import { logsMock } from 'src/test/mocks/logs.mock';
import { mailMock } from 'src/test/mocks/mail.mock';
import { TERMS_VERSION } from 'src/common/constants/terms';
import { AuthService } from './auth.service';
import { Role } from '@prisma/client';

jest.mock('bcrypt', () => ({
  compare: jest.fn(),
  hash: jest.fn(),
}));

describe('AuthService', () => {
  const jwt = { sign: jest.fn() };
  const service = new AuthService(
    prismaMock as unknown as PrismaService,
    jwt as unknown as JwtService,
    logsMock,
    mailMock,
  );
  const request = { user: { id: '1', email: 'ana@escola.edu.br' } };

  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(console, 'info').mockImplementation(() => undefined);
  });

  it('should authenticate', async () => {
    const acceptedAt = new Date('2026-10-28T12:00:00.000Z');
    prismaMock.user.findUnique.mockResolvedValue({
      id: '1',
      name: 'Ana',
      email: 'ana@escola.edu.br',
      role: 'STUDENT',
      registrationNumber: null,
      termsAcceptedAt: acceptedAt,
      termsVersion: TERMS_VERSION,
      tokenVersion: 0,
      password: 'passwordHash',
    });
    jest.mocked(bcrypt.compare).mockResolvedValue(true as never);
    jwt.sign.mockReturnValue('token');

    await expect(
      service.loginUser({ email: 'ana@escola.edu.br', password: 'Senha123' }),
    ).resolves.toEqual({
      accessToken: 'token',
      refreshToken: 'token',
      user: {
        id: '1',
        name: 'Ana',
        email: 'ana@escola.edu.br',
        role: 'STUDENT',
        registrationNumber: null,
        termsAcceptedAt: acceptedAt,
        termsVersion: TERMS_VERSION,
        requiresTermsAcceptance: false,
      },
    });

    expect(jwt.sign).toHaveBeenCalledWith({
      id: '1',
      email: 'ana@escola.edu.br',
      role: 'STUDENT',
      tokenVersion: 0,
    });
  });

  it('should return null terms fields at login when the user has not accepted yet', async () => {
    prismaMock.user.findUnique.mockResolvedValue({
      id: '2',
      name: 'Bia',
      email: 'bia@escola.edu.br',
      role: 'TEACHER',
      registrationNumber: null,
      termsAcceptedAt: null,
      termsVersion: null,
      password: 'passwordHash',
    });
    jest.mocked(bcrypt.compare).mockResolvedValue(true as never);
    jwt.sign.mockReturnValue('token');

    const result = await service.loginUser({
      email: 'bia@escola.edu.br',
      password: 'Senha123',
    });

    expect(result.user.termsAcceptedAt).toBeNull();
    expect(result.user.termsVersion).toBeNull();
  });

  it('should reject login with an invalid password', async () => {
    prismaMock.user.findUnique.mockResolvedValue({
      id: '1',
      password: 'hashedPassword',
    });
    jest.mocked(bcrypt.compare).mockResolvedValue(false as never);

    const loginUser = service.loginUser({
      email: 'ana@escola.edu.br',
      password: 'wrongPassword',
    });

    await expect(loginUser).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(loginUser).rejects.toThrow('Usuário ou senha inválidos');
    expect(jwt.sign).not.toHaveBeenCalled();
  });

  it('should require a password reset when the user has no password', async () => {
    prismaMock.user.findUnique.mockResolvedValue({
      id: '1',
      password: null,
    });

    const loginUser = service.loginUser({
      email: 'ana@escola.edu.br',
      password: 'Senha123',
    });

    await expect(loginUser).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(loginUser).rejects.toThrow(
      'É necessário solicitar o reset de senha.',
    );
    expect(bcrypt.compare).not.toHaveBeenCalled();
  });

  it('should change the password when the current password matches', async () => {
    prismaMock.user.findUnique.mockResolvedValue({
      id: '1',
      password: 'hash',
    });
    jest.mocked(bcrypt.compare).mockResolvedValue(true as never);
    jest.mocked(bcrypt.hash).mockResolvedValue('new-hash' as never);
    prismaMock.user.update.mockResolvedValue({ id: '1', tokenVersion: 1 });
    jwt.sign.mockReturnValue('token');

    await expect(
      service.changePassword(request, {
        email: 'ana@escola.edu.br',
        actualPassword: 'Senha123',
        newPassword: 'Senha321',
      }),
    ).resolves.toEqual({
      message: 'Senha redefinida com sucesso.',
      accessToken: 'token',
      refreshToken: 'token',
    });

    expect(prismaMock.user.update).toHaveBeenCalledWith({
      where: { id: '1' },
      data: { password: 'new-hash', tokenVersion: { increment: 1 } },
    });
  });

  it('should reject a password change when the current password does not match', async () => {
    prismaMock.user.findUnique.mockResolvedValue({
      id: '1',
      password: 'hash',
    });
    jest.mocked(bcrypt.compare).mockResolvedValue(false as never);
    jest.mocked(bcrypt.hash).mockResolvedValue('new-hash' as never);

    const changePassword = service.changePassword(request, {
      email: 'ana@escola.edu.br',
      actualPassword: 'Senha123',
      newPassword: 'Senha321',
    });

    await expect(changePassword).rejects.toBeInstanceOf(BadRequestException);
    await expect(changePassword).rejects.toThrow(
      'Não foi possível alterar a senha',
    );
    expect(prismaMock.user.update).not.toHaveBeenCalled();
  });

  it('should reject public registration for non-student roles', async () => {
    prismaMock.user.findUnique.mockResolvedValue(null);

    const register = service.registerUser({
      name: 'Prof',
      email: 'prof@escola.edu.br',
      password: 'Senha123',
      role: Role.TEACHER,
      acceptTerms: true,
    });

    await expect(register).rejects.toBeInstanceOf(BadRequestException);
    await expect(register).rejects.toThrow('Perfil de acesso não permitido');
    expect(prismaMock.user.create).not.toHaveBeenCalled();
  });

  it('should save the terms acceptance date and version on register', async () => {
    prismaMock.user.findUnique.mockResolvedValue(null);
    jest.mocked(bcrypt.hash).mockResolvedValue('hashed' as never);
    prismaMock.user.create.mockResolvedValue({
      id: '9',
      name: 'Carla',
      email: 'carla@escola.edu.br',
    });

    await expect(
      service.registerUser({
        name: 'Carla',
        email: 'carla@escola.edu.br',
        password: 'Senha123',
        role: Role.STUDENT,
        acceptTerms: true,
      }),
    ).resolves.toEqual({
      user: { id: '9', name: 'Carla', email: 'carla@escola.edu.br' },
    });

    expect(prismaMock.user.create).toHaveBeenCalledWith({
      data: {
        email: 'carla@escola.edu.br',
        name: 'Carla',
        role: Role.STUDENT,
        password: 'hashed',
        termsAcceptedAt: expect.any(Date),
        termsVersion: TERMS_VERSION,
      },
    });
    expect(logsMock.audit).toHaveBeenCalledWith(
      `Accept terms on register (v${TERMS_VERSION})`,
      '9',
    );
  });

  it('should record the terms acceptance on first access', async () => {
    const acceptedAt = new Date('2026-10-28T12:00:00.000Z');
    prismaMock.user.findUnique.mockResolvedValue({
      id: '1',
      anonymizedAt: null,
      termsAcceptedAt: null,
      termsVersion: null,
    });
    prismaMock.user.update.mockResolvedValue({
      termsAcceptedAt: acceptedAt,
      termsVersion: TERMS_VERSION,
    });

    await expect(service.acceptTerms({ id: '1' })).resolves.toEqual({
      termsAcceptedAt: acceptedAt,
      termsVersion: TERMS_VERSION,
    });

    expect(prismaMock.user.update).toHaveBeenCalledWith({
      where: { id: '1' },
      data: { termsAcceptedAt: expect.any(Date), termsVersion: TERMS_VERSION },
      select: { termsAcceptedAt: true, termsVersion: true },
    });
    expect(logsMock.audit).toHaveBeenCalledWith(
      `Accept terms on first access (v${TERMS_VERSION})`,
      '1',
    );
  });

  it('should keep the original acceptance when the current version was already accepted', async () => {
    const acceptedAt = new Date('2026-10-01T12:00:00.000Z');
    prismaMock.user.findUnique.mockResolvedValue({
      id: '1',
      anonymizedAt: null,
      termsAcceptedAt: acceptedAt,
      termsVersion: TERMS_VERSION,
    });

    await expect(service.acceptTerms({ id: '1' })).resolves.toEqual({
      termsAcceptedAt: acceptedAt,
      termsVersion: TERMS_VERSION,
    });

    expect(prismaMock.user.update).not.toHaveBeenCalled();
  });

  it('should reject the terms acceptance for unknown or anonymized users', async () => {
    prismaMock.user.findUnique.mockResolvedValue(null);
    await expect(service.acceptTerms({ id: '1' })).rejects.toBeInstanceOf(
      UnauthorizedException,
    );

    prismaMock.user.findUnique.mockResolvedValue({
      id: '1',
      anonymizedAt: new Date(),
    });
    await expect(service.acceptTerms({ id: '1' })).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    expect(prismaMock.user.update).not.toHaveBeenCalled();
  });

  describe('resetPassword', () => {
    const resetData = {
      email: 'ana@escola.edu.br',
      code: '123456',
      newPassword: 'NovaSenha123',
    };

    const mockValidResetToken = () => {
      prismaMock.passwordResetToken.findUnique.mockResolvedValue({
        userId: '1',
        code: 'codeHash',
        attempts: 0,
        expiresAt: new Date(Date.now() + 5 * 60 * 1000),
        usedAt: null,
      });
      prismaMock.passwordResetToken.update.mockResolvedValue({});
      prismaMock.user.update.mockResolvedValue({});
      jest.mocked(bcrypt.compare).mockResolvedValue(true as never);
      jest.mocked(bcrypt.hash).mockResolvedValue('newPasswordHash' as never);
    };

    it('should count a failed attempt when the code is wrong', async () => {
      prismaMock.user.findUnique.mockResolvedValue({ id: '1' });
      prismaMock.passwordResetToken.findUnique.mockResolvedValue({
        userId: '1',
        code: 'codeHash',
        attempts: 2,
        expiresAt: new Date(Date.now() + 5 * 60 * 1000),
        usedAt: null,
      });
      prismaMock.passwordResetToken.update.mockResolvedValue({});
      jest.mocked(bcrypt.compare).mockResolvedValue(false as never);

      await expect(service.resetPassword(resetData)).rejects.toBeInstanceOf(
        UnauthorizedException,
      );

      expect(prismaMock.passwordResetToken.update).toHaveBeenCalledWith({
        where: { userId: '1' },
        data: { attempts: { increment: 1 } },
      });
      expect(prismaMock.user.update).not.toHaveBeenCalled();
    });

    it('should block the code after too many failed attempts', async () => {
      prismaMock.user.findUnique.mockResolvedValue({ id: '1' });
      prismaMock.passwordResetToken.findUnique.mockResolvedValue({
        userId: '1',
        code: 'codeHash',
        attempts: 5,
        expiresAt: new Date(Date.now() + 5 * 60 * 1000),
        usedAt: null,
      });
      jest.mocked(bcrypt.compare).mockResolvedValue(true as never);

      await expect(service.resetPassword(resetData)).rejects.toBeInstanceOf(
        UnauthorizedException,
      );

      expect(bcrypt.compare).not.toHaveBeenCalled();
      expect(prismaMock.user.update).not.toHaveBeenCalled();
    });

    it('should require accepting the terms when the account has not accepted yet', async () => {
      prismaMock.user.findUnique.mockResolvedValue({
        id: '1',
        termsAcceptedAt: null,
        termsVersion: null,
      });
      mockValidResetToken();

      await expect(service.resetPassword(resetData)).rejects.toBeInstanceOf(
        BadRequestException,
      );
      await expect(
        service.resetPassword({ ...resetData, acceptTerms: false }),
      ).rejects.toBeInstanceOf(BadRequestException);

      expect(prismaMock.user.update).not.toHaveBeenCalled();
      expect(prismaMock.passwordResetToken.update).not.toHaveBeenCalled();
    });

    it('should save the terms acceptance together with the new password', async () => {
      prismaMock.user.findUnique.mockResolvedValue({
        id: '1',
        termsAcceptedAt: null,
        termsVersion: null,
      });
      mockValidResetToken();

      await expect(
        service.resetPassword({ ...resetData, acceptTerms: true }),
      ).resolves.toEqual({ message: 'Senha redefinida com sucesso.' });

      expect(prismaMock.user.update).toHaveBeenCalledWith({
        where: { id: '1' },
        data: {
          password: 'newPasswordHash',
          tokenVersion: { increment: 1 },
          termsAcceptedAt: expect.any(Date),
          termsVersion: TERMS_VERSION,
        },
      });
      expect(logsMock.audit).toHaveBeenCalledWith(
        `Accept terms on password reset (v${TERMS_VERSION})`,
        '1',
      );
      expect(logsMock.audit).toHaveBeenCalledWith('Reset password', '1');
    });

    it('should keep the original acceptance when the account already accepted', async () => {
      prismaMock.user.findUnique.mockResolvedValue({
        id: '1',
        termsAcceptedAt: new Date('2026-10-01T12:00:00.000Z'),
        termsVersion: TERMS_VERSION,
      });
      mockValidResetToken();

      await expect(service.resetPassword(resetData)).resolves.toEqual({
        message: 'Senha redefinida com sucesso.',
      });

      expect(prismaMock.user.update).toHaveBeenCalledWith({
        where: { id: '1' },
        data: { password: 'newPasswordHash', tokenVersion: { increment: 1 } },
      });
      expect(logsMock.audit).not.toHaveBeenCalledWith(
        `Accept terms on password reset (v${TERMS_VERSION})`,
        '1',
      );
    });
  });

  it('should return the logged user', async () => {
    const acceptedAt = new Date('2026-10-28T12:00:00.000Z');
    prismaMock.user.findUnique.mockResolvedValue({
      id: '1',
      name: 'Ana',
      email: 'ana@escola.edu.br',
      role: 'STUDENT',
      registrationNumber: null,
      termsAcceptedAt: acceptedAt,
      termsVersion: TERMS_VERSION,
    });

    await expect(
      service.me({ id: '1', email: 'ana@escola.edu.br' }),
    ).resolves.toEqual({
      id: '1',
      name: 'Ana',
      email: 'ana@escola.edu.br',
      role: 'STUDENT',
      registrationNumber: null,
      termsAcceptedAt: acceptedAt,
      termsVersion: TERMS_VERSION,
      requiresTermsAcceptance: false,
    });

    expect(prismaMock.user.findUnique).toHaveBeenCalledWith({
      where: { id: '1' },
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
  });
});
