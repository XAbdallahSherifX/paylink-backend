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
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiForbiddenResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import type { AuthenticatedUser } from '../../common/interfaces/authenticated-user.interface.js';
import { SWAGGER_BEARER_AUTH_NAME } from '../../common/swagger/setup-swagger.js';
import {
  AuthService,
  type LoginResult,
  type UserProfile,
} from './auth.service.js';
import { type LoginDto, loginDtoSchema } from './dto/login.dto.js';
import { RolePolicy } from './policies/role.policy.js';

@ApiTags('Auth')
@Controller('auth')
export class AuthController {
  constructor(private readonly authService: AuthService) {}

  @Post('login')
  @Public()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Authenticate user and issue JWT access token',
    description:
      'Accepts either email (case-insensitive) or Egyptian mobile number (+201[0125]XXXXXXXX) and password.',
  })
  @ApiOkResponse({
    description: 'Authentication succeeded; JWT access token and sanitized user returned.',
    schema: {
      type: 'object',
      properties: {
        accessToken: { type: 'string' },
        tokenType: { type: 'string', example: 'Bearer' },
        expiresIn: { type: 'string', example: '15m' },
        user: {
          type: 'object',
          properties: {
            userId: { type: 'string', format: 'uuid' },
            fullName: { type: 'string' },
            phoneNumber: { type: 'string' },
            email: { type: 'string', format: 'email' },
            role: { type: 'string', enum: ['Customer', 'Agent', 'Support', 'Admin'] },
            verificationLevel: { type: 'string', enum: ['Basic', 'Verified'] },
            isBlocked: { type: 'boolean' },
            blockedUntil: { type: 'string', format: 'date-time', nullable: true },
          },
        },
      },
    },
  })
  @ApiBadRequestResponse({ description: 'Invalid login payload.' })
  @ApiUnauthorizedResponse({ description: 'Invalid credentials or unsupported role.' })
  async login(
    @Body({ schema: loginDtoSchema }) dto: LoginDto,
  ): Promise<LoginResult> {
    return this.authService.login(dto);
  }

  @Get('me')
  @Authenticate()
  @Can(RolePolicy, 'authenticated')
  @ApiBearerAuth(SWAGGER_BEARER_AUTH_NAME)
  @ApiOperation({
    summary: 'Get current authenticated user profile',
    description: 'Returns live DB-backed user profile and normalized effective block state.',
  })
  @ApiOkResponse({
    description: 'Authenticated user profile returned.',
    schema: {
      type: 'object',
      properties: {
        userId: { type: 'string', format: 'uuid' },
        fullName: { type: 'string' },
        phoneNumber: { type: 'string' },
        email: { type: 'string', format: 'email' },
        role: { type: 'string', enum: ['Customer', 'Agent', 'Support', 'Admin'] },
        verificationLevel: { type: 'string', enum: ['Basic', 'Verified'] },
        isBlocked: { type: 'boolean' },
        blockedUntil: { type: 'string', format: 'date-time', nullable: true },
        createdAt: { type: 'string', format: 'date-time' },
      },
    },
  })
  @ApiUnauthorizedResponse({ description: 'Missing, expired, invalid token, or deleted user.' })
  @ApiForbiddenResponse({ description: 'Blocked staff account denied.' })
  async getMe(@CurrentUser() user: AuthenticatedUser): Promise<UserProfile> {
    return this.authService.getProfile(user.userId);
  }
}
