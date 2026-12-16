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
import type { AuthenticatedUser } from '../../../common/interfaces/authenticated-user.interface.js';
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

@Controller('users')
export class UsersController {
  constructor(private readonly usersService: UsersService) {}

  @Post('register')
  @Public()
  @HttpCode(HttpStatus.CREATED)
  async register(
    @Body({ schema: registerUserDtoSchema }) dto: RegisterUserDto,
  ): Promise<RegisterUserResponseDto> {
    return this.usersService.register(dto);
  }

  @Patch(':id/verify')
  @Authenticate()
  @Can(RolePolicy, 'admin')
  @HttpCode(HttpStatus.OK)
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
