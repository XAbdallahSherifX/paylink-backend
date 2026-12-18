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
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiConflictResponse,
  ApiCreatedResponse,
  ApiForbiddenResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
  ApiUnauthorizedResponse,
  ApiUnprocessableEntityResponse,
} from '@nestjs/swagger';
import type { AuthenticatedUser } from '../../../common/interfaces/authenticated-user.interface.js';
import { SWAGGER_BEARER_AUTH_NAME } from '../../../common/swagger/setup-swagger.js';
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

@ApiTags('Wallets')
@ApiBearerAuth(SWAGGER_BEARER_AUTH_NAME)
@Controller('wallets')
export class WalletsController {
  constructor(private readonly walletsService: WalletsService) {}

  @Get('me/balance')
  @Authenticate()
  @Can(RolePolicy, 'customerOrAgent')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Get authenticated Customer or Agent wallet balances',
    description: 'Available and held EGP balances derived strictly from immutable ledger entries.',
  })
  @ApiOkResponse({
    description: 'Current wallet balances in EGP.',
    schema: {
      type: 'object',
      properties: {
        walletId: { type: 'string', format: 'uuid' },
        currency: { type: 'string', example: 'EGP' },
        availableBalance: { type: 'string', example: '1500.00' },
        heldBalance: { type: 'string', example: '352.50' },
        totalBalance: { type: 'string', example: '1852.50' },
      },
    },
  })
  @ApiUnauthorizedResponse({ description: 'Unauthorized.' })
  @ApiForbiddenResponse({ description: 'Customer or Agent role required.' })
  @ApiNotFoundResponse({ description: 'Wallet not found.' })
  async getMyBalance(
    @CurrentUser() actor: AuthenticatedUser,
  ): Promise<WalletBalanceDto> {
    return this.walletsService.getMyBalance(actor.userId);
  }

  @Get('me/transactions')
  @Authenticate()
  @Can(RolePolicy, 'customerOrAgent')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Get paginated wallet ledger history and rejected attempts',
  })
  @ApiOkResponse({ description: 'Paginated wallet transaction history returned.' })
  @ApiBadRequestResponse({ description: 'Invalid pagination parameters.' })
  @ApiUnauthorizedResponse({ description: 'Unauthorized.' })
  @ApiForbiddenResponse({ description: 'Customer or Agent role required.' })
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
  @ApiOperation({
    summary: 'Fund authenticated Customer wallet via simulated debit/credit card',
  })
  @ApiCreatedResponse({ description: 'Top-up processed and ledger credited.' })
  @ApiBadRequestResponse({ description: 'Invalid card top-up request.' })
  @ApiUnauthorizedResponse({ description: 'Unauthorized.' })
  @ApiForbiddenResponse({ description: 'Customer role required (or account blocked).' })
  @ApiUnprocessableEntityResponse({ description: 'Simulated card declined.' })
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
  @ApiOperation({
    summary: 'Credit Customer wallet via Agent cash deposit receipt',
  })
  @ApiCreatedResponse({ description: 'Customer wallet credited from Agent cash deposit.' })
  @ApiBadRequestResponse({ description: 'Invalid agent cash top-up payload.' })
  @ApiUnauthorizedResponse({ description: 'Unauthorized.' })
  @ApiForbiddenResponse({ description: 'Agent role required (or account blocked).' })
  @ApiNotFoundResponse({ description: 'Customer account not found.' })
  @ApiConflictResponse({ description: 'Duplicate external cash reference.' })
  async topUpByAgentCash(
    @CurrentUser() actor: AuthenticatedUser,
    @Body({ schema: agentCashTopUpDtoSchema }) dto: AgentCashTopUpDto,
  ): Promise<AgentCashTopUpResponseDto> {
    return this.walletsService.topUpByAgentCash(actor.userId, dto);
  }
}
