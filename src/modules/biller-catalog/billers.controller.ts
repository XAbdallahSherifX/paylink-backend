import { Authenticate, CurrentUser } from '@nestjs/authentication';
import { Can } from '@nestjs/authorization';
import {
  Body, Controller, Get, HttpCode, HttpStatus, Param, ParseUUIDPipe, Patch, Post,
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
import type { AuthenticatedUser } from '../../common/interfaces/authenticated-user.interface.js';
import { SWAGGER_BEARER_AUTH_NAME } from '../../common/swagger/setup-swagger.js';
import { RolePolicy } from '../auth/policies/role.policy.js';
import { BillerCatalogService } from './biller-catalog.service.js';
import {
  createBillerSchema, createServiceSchema, reasonBodySchema, updateBillerSchema, updateServiceSchema,
  type CreateBillerDto, type CreateServiceDto, type ReasonBodyDto, type UpdateBillerDto, type UpdateServiceDto,
} from './dto/biller.dto.js';

@ApiTags('Biller Catalog')
@ApiBearerAuth(SWAGGER_BEARER_AUTH_NAME)
@Controller()
@Authenticate()
export class BillersController {
  constructor(private readonly catalog: BillerCatalogService) {}

  @Get('billers')
  @Can(RolePolicy, 'customerOrAgent')
  @ApiOperation({ summary: 'List active billers and active services (Customer or Agent)' })
  @ApiOkResponse({ description: 'Active billers and their active services returned.' })
  @ApiUnauthorizedResponse({ description: 'Unauthorized.' })
  @ApiForbiddenResponse({ description: 'Customer or Agent role required.' })
  list() {
    return this.catalog.listActiveCatalog();
  }

  @Get('admin/billers')
  @Can(RolePolicy, 'admin')
  @ApiOperation({ summary: 'List all billers and services including inactive ones (Admin only)' })
  @ApiOkResponse({ description: 'Complete biller catalog returned.' })
  @ApiUnauthorizedResponse({ description: 'Unauthorized.' })
  @ApiForbiddenResponse({ description: 'Admin role required.' })
  listAll() {
    return this.catalog.listAllCatalog();
  }

  @Post('admin/billers')
  @Can(RolePolicy, 'admin')
  @ApiOperation({ summary: 'Create a new biller (Admin only)' })
  @ApiCreatedResponse({ description: 'Biller created and audited.' })
  @ApiBadRequestResponse({ description: 'Validation error.' })
  @ApiUnauthorizedResponse({ description: 'Unauthorized.' })
  @ApiForbiddenResponse({ description: 'Admin role required.' })
  @ApiConflictResponse({ description: 'Biller code or name already exists.' })
  create(@Body({ schema: createBillerSchema }) dto: CreateBillerDto, @CurrentUser() u: AuthenticatedUser) {
    return this.catalog.createBiller(dto, u);
  }

  @Patch('admin/billers/:billerId')
  @Can(RolePolicy, 'admin')
  @ApiOperation({ summary: 'Update biller metadata (Admin only)' })
  @ApiParam({ name: 'billerId', format: 'uuid', description: 'Biller UUID' })
  @ApiOkResponse({ description: 'Biller updated and audited.' })
  @ApiBadRequestResponse({ description: 'Validation error.' })
  @ApiUnauthorizedResponse({ description: 'Unauthorized.' })
  @ApiForbiddenResponse({ description: 'Admin role required.' })
  @ApiNotFoundResponse({ description: 'Biller not found.' })
  @ApiConflictResponse({ description: 'Duplicate biller name.' })
  update(
    @Param('billerId', ParseUUIDPipe) id: string,
    @Body({ schema: updateBillerSchema }) dto: UpdateBillerDto,
    @CurrentUser() u: AuthenticatedUser,
  ) {
    return this.catalog.updateBiller(id, dto, u);
  }

  @Post('admin/billers/:billerId/disable')
  @Can(RolePolicy, 'admin')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Disable a biller (Admin only)' })
  @ApiParam({ name: 'billerId', format: 'uuid', description: 'Biller UUID' })
  @ApiOkResponse({ description: 'Biller disabled and audited.' })
  @ApiBadRequestResponse({ description: 'Validation error.' })
  @ApiUnauthorizedResponse({ description: 'Unauthorized.' })
  @ApiForbiddenResponse({ description: 'Admin role required.' })
  @ApiNotFoundResponse({ description: 'Biller not found.' })
  @ApiConflictResponse({ description: 'Biller is already disabled.' })
  disable(
    @Param('billerId', ParseUUIDPipe) id: string,
    @Body({ schema: reasonBodySchema }) dto: ReasonBodyDto,
    @CurrentUser() u: AuthenticatedUser,
  ) {
    return this.catalog.setBillerActive(id, false, dto.reason, u);
  }

  @Post('admin/billers/:billerId/enable')
  @Can(RolePolicy, 'admin')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Re-enable a disabled biller (Admin only)' })
  @ApiParam({ name: 'billerId', format: 'uuid', description: 'Biller UUID' })
  @ApiOkResponse({ description: 'Biller enabled and audited.' })
  @ApiBadRequestResponse({ description: 'Validation error.' })
  @ApiUnauthorizedResponse({ description: 'Unauthorized.' })
  @ApiForbiddenResponse({ description: 'Admin role required.' })
  @ApiNotFoundResponse({ description: 'Biller not found.' })
  @ApiConflictResponse({ description: 'Biller is already active.' })
  enable(
    @Param('billerId', ParseUUIDPipe) id: string,
    @Body({ schema: reasonBodySchema }) dto: ReasonBodyDto,
    @CurrentUser() u: AuthenticatedUser,
  ) {
    return this.catalog.setBillerActive(id, true, dto.reason, u);
  }

  @Post('admin/billers/:billerId/services')
  @Can(RolePolicy, 'admin')
  @ApiOperation({ summary: 'Add a service to a biller (Admin only)' })
  @ApiParam({ name: 'billerId', format: 'uuid', description: 'Biller UUID' })
  @ApiCreatedResponse({ description: 'Service created with limits and audited.' })
  @ApiBadRequestResponse({ description: 'Invalid service bounds or required fields schema.' })
  @ApiUnauthorizedResponse({ description: 'Unauthorized.' })
  @ApiForbiddenResponse({ description: 'Admin role required.' })
  @ApiNotFoundResponse({ description: 'Biller not found.' })
  @ApiConflictResponse({ description: 'Service name already exists for this biller.' })
  addService(
    @Param('billerId', ParseUUIDPipe) id: string,
    @Body({ schema: createServiceSchema }) dto: CreateServiceDto,
    @CurrentUser() u: AuthenticatedUser,
  ) {
    return this.catalog.addService(id, dto, u);
  }

  @Patch('admin/biller-services/:serviceId')
  @Can(RolePolicy, 'admin')
  @ApiOperation({ summary: 'Update a biller service and limits (Admin only)' })
  @ApiParam({ name: 'serviceId', format: 'uuid', description: 'Biller Service UUID' })
  @ApiOkResponse({ description: 'Service updated and audited.' })
  @ApiBadRequestResponse({ description: 'Invalid service bounds or fields.' })
  @ApiUnauthorizedResponse({ description: 'Unauthorized.' })
  @ApiForbiddenResponse({ description: 'Admin role required.' })
  @ApiNotFoundResponse({ description: 'Biller service not found.' })
  @ApiConflictResponse({ description: 'Duplicate service name for biller.' })
  updateService(
    @Param('serviceId', ParseUUIDPipe) id: string,
    @Body({ schema: updateServiceSchema }) dto: UpdateServiceDto,
    @CurrentUser() u: AuthenticatedUser,
  ) {
    return this.catalog.updateService(id, dto, u);
  }

  @Post('admin/biller-services/:serviceId/disable')
  @Can(RolePolicy, 'admin')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Disable a biller service (Admin only)' })
  @ApiParam({ name: 'serviceId', format: 'uuid', description: 'Biller Service UUID' })
  @ApiOkResponse({ description: 'Service disabled and audited.' })
  @ApiBadRequestResponse({ description: 'Validation error.' })
  @ApiUnauthorizedResponse({ description: 'Unauthorized.' })
  @ApiForbiddenResponse({ description: 'Admin role required.' })
  @ApiNotFoundResponse({ description: 'Service not found.' })
  @ApiConflictResponse({ description: 'Service is already disabled.' })
  disableService(
    @Param('serviceId', ParseUUIDPipe) id: string,
    @Body({ schema: reasonBodySchema }) dto: ReasonBodyDto,
    @CurrentUser() u: AuthenticatedUser,
  ) {
    return this.catalog.setServiceActive(id, false, dto.reason, u);
  }

  @Post('admin/biller-services/:serviceId/enable')
  @Can(RolePolicy, 'admin')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Re-enable a biller service (Admin only)' })
  @ApiParam({ name: 'serviceId', format: 'uuid', description: 'Biller Service UUID' })
  @ApiOkResponse({ description: 'Service enabled and audited.' })
  @ApiBadRequestResponse({ description: 'Validation error.' })
  @ApiUnauthorizedResponse({ description: 'Unauthorized.' })
  @ApiForbiddenResponse({ description: 'Admin role required.' })
  @ApiNotFoundResponse({ description: 'Service not found.' })
  @ApiConflictResponse({ description: 'Service is already active.' })
  enableService(
    @Param('serviceId', ParseUUIDPipe) id: string,
    @Body({ schema: reasonBodySchema }) dto: ReasonBodyDto,
    @CurrentUser() u: AuthenticatedUser,
  ) {
    return this.catalog.setServiceActive(id, true, dto.reason, u);
  }
}