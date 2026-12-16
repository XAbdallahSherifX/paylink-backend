import { Authenticate, CurrentUser } from '@nestjs/authentication';
import { Can } from '@nestjs/authorization';
import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Post,
  Query,
} from '@nestjs/common';
import type { AuthenticatedUser } from '../../../common/interfaces/authenticated-user.interface.js';
import { RolePolicy } from '../../auth/policies/role.policy.js';
import {
  agentCashTopUpDtoSchema,
  cardTopUpDtoSchema,
  walletTransactionsQuerySchema,
  type AgentCashTopUpDto,
  type AgentCashTopUpResponseDto,
  type CardTopUpDto,
  type CardTopUpResponseDto,
  type PaginatedWalletHistoryDto,
  type WalletBalanceDto,
  type WalletTransactionsQueryDto,
} from '../dto/wallet.dto.js';
import { WalletsService } from '../services/wallets.service.js';

@Controller('wallets')
export class WalletsController {
  constructor(private readonly walletsService: WalletsService) {}

  @Get('me/balance')
  @Authenticate()
  @Can(RolePolicy, 'customerOrAgent')
  @HttpCode(HttpStatus.OK)
  async getMyBalance(
    @CurrentUser() actor: AuthenticatedUser,
  ): Promise<WalletBalanceDto> {
    return this.walletsService.getMyBalance(actor.userId);
  }

  @Get('me/transactions')
  @Authenticate()
  @Can(RolePolicy, 'customerOrAgent')
  @HttpCode(HttpStatus.OK)
  async getMyTransactions(
    @CurrentUser() actor: AuthenticatedUser,
    @Query({ schema: walletTransactionsQuerySchema })
    query: WalletTransactionsQueryDto,
  ): Promise<PaginatedWalletHistoryDto> {
    return this.walletsService.getMyTransactions(actor.userId, query);
  }

  @Post('topup/card')
  @Authenticate()
  @Can(RolePolicy, 'customer')
  @HttpCode(HttpStatus.CREATED)
  async topUpByCard(
    @CurrentUser() actor: AuthenticatedUser,
    @Body({ schema: cardTopUpDtoSchema }) dto: CardTopUpDto,
  ): Promise<CardTopUpResponseDto> {
    return this.walletsService.topUpByCard(actor.userId, dto);
  }

  @Post('topup/agent-cash')
  @Authenticate()
  @Can(RolePolicy, 'agent')
  @HttpCode(HttpStatus.CREATED)
  async topUpByAgentCash(
    @CurrentUser() actor: AuthenticatedUser,
    @Body({ schema: agentCashTopUpDtoSchema }) dto: AgentCashTopUpDto,
  ): Promise<AgentCashTopUpResponseDto> {
    return this.walletsService.topUpByAgentCash(actor.userId, dto);
  }
}
