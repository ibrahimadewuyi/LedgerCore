import type { IncomingMessage, ServerResponse } from 'node:http';
import { Body, Controller, Header, HttpCode, Post, Req, Res } from '@nestjs/common';
import { Public } from '../access-control/route-audience.ts';
import { InvalidRefreshTokenError, RefreshAlreadyUsedError } from './auth-errors.ts';
import { AuthService } from './auth.service.ts';
import { LOGIN, parseCredentials, REGISTRATION } from './credentials.ts';
import { clearRefreshCookie, readRefreshCookie, setRefreshCookie } from './refresh-cookie.ts';

// Headers set before an error is thrown are kept: the error filter answers on the same response.
@Controller('auth')
export class AuthController {
  constructor(private readonly auth: AuthService) {}

  @Public()
  @Post('register')
  @Header('Cache-Control', 'no-store')
  register(@Body() body: unknown): Promise<{ id: string; email: string }> {
    return this.auth.register(parseCredentials(REGISTRATION, body));
  }

  @Public()
  @Post('login')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async login(@Body() body: unknown, @Res({ passthrough: true }) response: ServerResponse) {
    const { accessToken, refresh } = await this.auth.login(parseCredentials(LOGIN, body));
    setRefreshCookie(response, refresh);
    return { accessToken };
  }

  @Public()
  @Post('refresh')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async refresh(@Req() request: IncomingMessage, @Res({ passthrough: true }) response: ServerResponse) {
    try {
      const { accessToken, refresh } = await this.auth.refresh(readRefreshCookie(request));
      setRefreshCookie(response, refresh);
      return { accessToken };
    } catch (error) {
      if (error instanceof InvalidRefreshTokenError) clearRefreshCookie(response);
      // The cookie stays: another tab may already have put the new token in it.
      if (error instanceof RefreshAlreadyUsedError) response.setHeader('Retry-After', '1');
      throw error;
    }
  }

  /** The cookie is cleared only once the token is revoked, so a failed logout can be repeated. */
  @Public()
  @Post('logout')
  @HttpCode(204)
  @Header('Cache-Control', 'no-store')
  async logout(@Req() request: IncomingMessage, @Res({ passthrough: true }) response: ServerResponse): Promise<void> {
    await this.auth.logout(readRefreshCookie(request));
    clearRefreshCookie(response);
  }
}
