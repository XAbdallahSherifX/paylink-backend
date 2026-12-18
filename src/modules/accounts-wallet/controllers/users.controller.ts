import { Authenticate, CurrentUser, Public } from '@nestjs/authentication';
import { Can } from '@nestjs/authorization';
import {
  Body,
  Controller,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
} from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiConflictResponse,
  ApiCreatedResponse,
  ApiForbiddenResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import type { AuthenticatedUser } from '../../../common/interfaces/authenticated-user.interface.js';
import { SWAGGER_BEARER_AUTH_NAME } from '../../../common/swagger/setup-swagger.js';
import { RolePolicy } from '../../auth/policies/role.policy.js';
import {
  blockUserDtoSchema,
  registerUserDtoSchema,
  unblockUserDtoSchema,
  uuidParamSchema,
  verifyUserDtoSchema,
  type BlockStatusUserResponseDto,
  type BlockUserDto,
  type RegisterUserDto,
  type RegisterUserResponseDto,
  type UnblockUserDto,
  type VerifyUserDto,
  type VerifyUserResponseDto,
} from '../dto/user.dto.js';
import { UsersService } from '../services/users.service.js';

@ApiTags('Users')
@Controller('users')
export class UsersController {
  constructor(private readonly usersService: UsersService) {}

  @Post('register')
  @Public()
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({
    summary: 'Register Customer or Agent account with zero-balance EGP wallet',
  })
  @ApiCreatedResponse({
    description: 'User and zero-balance EGP wallet created.',
    schema: {
      type: 'object',
      properties: {
        user: {
          type: 'object',
          properties: {
            userId: { type: 'string', format: 'uuid' },
            fullName: { type: 'string' },
            phoneNumber: { type: 'string' },
            email: { type: 'string', format: 'email' },
            role: { type: 'string', enum: ['Customer', 'Agent'] },
            verificationLevel: { type: 'string', enum: ['Basic', 'Verified'] },
            isBlocked: { type: 'boolean' },
            blockedUntil: { type: 'string', format: 'date-time', nullable: true },
            createdAt: { type: 'string', format: 'date-time' },
          },
        },
        wallet: {
          type: 'object',
          properties: {
            walletId: { type: 'string', format: 'uuid' },
            userId: { type: 'string', format: 'uuid' },
            currency: { type: 'string', example: 'EGP' },
            availableBalance: { type: 'string', example: '0.00' },
            heldBalance: { type: 'string', example: '0.00' },
          },
        },
      },
    },
  })
  @ApiBadRequestResponse({ description: 'Invalid registration payload.' })
  @ApiConflictResponse({ description: 'Email or phone number already registered.' })
  async register(
    @Body({ schema: registerUserDtoSchema }) dto: RegisterUserDto,
  ): Promise<RegisterUserResponseDto> {
    return this.usersService.register(dto);
  }

  @Patch(':id/verify')
  @Authenticate()
  @Can(RolePolicy, 'admin')
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth(SWAGGER_BEARER_AUTH_NAME)
  @ApiOperation({
    summary: 'Upgrade user verification tier from Basic to Verified (Admin only)',
  })
  @ApiParam({ name: 'id', format: 'uuid', description: 'Target user ID' })
  @ApiOkResponse({ description: 'User upgraded to Verified and audited.' })
  @ApiBadRequestResponse({ description: 'Invalid user ID or reason.' })
  @ApiUnauthorizedResponse({ description: 'Unauthorized.' })
  @ApiForbiddenResponse({ description: 'Admin role required.' })
  @ApiNotFoundResponse({ description: 'Target user not found.' })
  @ApiConflictResponse({ description: 'User is already Verified.' })
  async verify(
    @Param('id', { schema: uuidParamSchema }) targetUserId: string,
    @Body({ schema: verifyUserDtoSchema }) dto: VerifyUserDto,
    @CurrentUser() actor: AuthenticatedUser,
  ): Promise<VerifyUserResponseDto> {
    return this.usersService.upgradeToVerified(
      actor.userId,
      targetUserId,
      dto.reason,
    );
  }

  @Patch(':id/block')
  @Authenticate()
  @Can(RolePolicy, 'support')
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth(SWAGGER_BEARER_AUTH_NAME)
  @ApiOperation({
    summary: 'Manually block an account (Support only)',
  })
  @ApiParam({ name: 'id', format: 'uuid', description: 'Target user ID' })
  @ApiOkResponse({ description: 'Account blocked and audited.' })
  @ApiBadRequestResponse({ description: 'Invalid user ID or reason.' })
  @ApiUnauthorizedResponse({ description: 'Unauthorized.' })
  @ApiForbiddenResponse({ description: 'Support role required.' })
  @ApiNotFoundResponse({ description: 'Target user not found.' })
  @ApiConflictResponse({ description: 'User is already manually blocked.' })
  async block(
    @Param('id', { schema: uuidParamSchema }) targetUserId: string,
    @Body({ schema: blockUserDtoSchema }) dto: BlockUserDto,
    @CurrentUser() actor: AuthenticatedUser,
  ): Promise<BlockStatusUserResponseDto> {
    return this.usersService.blockAccount(
      actor.userId,
      targetUserId,
      dto.reason,
    );
  }

  @Patch(':id/unblock')
  @Authenticate()
  @Can(RolePolicy, 'support')
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth(SWAGGER_BEARER_AUTH_NAME)
  @ApiOperation({
    summary: 'Manually unblock an account (Support only)',
  })
  @ApiParam({ name: 'id', format: 'uuid', description: 'Target user ID' })
  @ApiOkResponse({ description: 'Account unblocked and audited.' })
  @ApiBadRequestResponse({ description: 'Invalid user ID or reason.' })
  @ApiUnauthorizedResponse({ description: 'Unauthorized.' })
  @ApiForbiddenResponse({ description: 'Support role required.' })
  @ApiNotFoundResponse({ description: 'Target user not found.' })
  @ApiConflictResponse({ description: 'Account is not currently blocked.' })
  async unblock(
    @Param('id', { schema: uuidParamSchema }) targetUserId: string,
    @Body({ schema: unblockUserDtoSchema }) dto: UnblockUserDto,
    @CurrentUser() actor: AuthenticatedUser,
  ): Promise<BlockStatusUserResponseDto> {
    return this.usersService.unblockAccount(
      actor.userId,
      targetUserId,
      dto.reason,
    );
  }
}
