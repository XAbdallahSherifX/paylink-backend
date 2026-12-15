import { Authenticate, CurrentUser, Public } from '@nestjs/authentication';
import { Can } from '@nestjs/authorization';
import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Post,
} from '@nestjs/common';
import type { AuthenticatedUser } from '../../common/interfaces/authenticated-user.interface.js';
import {
  AuthService,
  type LoginResult,
  type UserProfile,
} from './auth.service.js';
import { type LoginDto, loginDtoSchema } from './dto/login.dto.js';
import { RolePolicy } from './policies/role.policy.js';

@Controller('auth')
export class AuthController {
  constructor(private readonly authService: AuthService) {}

  @Post('login')
  @Public()
  @HttpCode(HttpStatus.OK)
  async login(
    @Body({ schema: loginDtoSchema }) dto: LoginDto,
  ): Promise<LoginResult> {
    return this.authService.login(dto);
  }

  @Get('me')
  @Authenticate()
  @Can(RolePolicy, 'authenticated')
  async getMe(@CurrentUser() user: AuthenticatedUser): Promise<UserProfile> {
    return this.authService.getProfile(user.userId);
  }
}
