import { Authenticate, CurrentUser } from '@nestjs/authentication';
import { Can } from '@nestjs/authorization';
import {
  Body, Controller, Get, HttpCode, HttpStatus, Param, ParseUUIDPipe, Patch, Post,
} from '@nestjs/common';
import type { AuthenticatedUser } from '../../common/interfaces/authenticated-user.interface.js';
import { RolePolicy } from '../auth/policies/role.policy.js';
import { BillerCatalogService } from './biller-catalog.service.js';
import {
  createBillerSchema, createServiceSchema, reasonBodySchema, updateBillerSchema, updateServiceSchema,
  type CreateBillerDto, type CreateServiceDto, type ReasonBodyDto, type UpdateBillerDto, type UpdateServiceDto,
} from './dto/biller.dto.js';

@Controller()
@Authenticate()
export class BillersController {
  constructor(private readonly catalog: BillerCatalogService) {}

  @Get('billers')
  @Can(RolePolicy, 'customerOrAgent')
  list() {
    return this.catalog.listActiveCatalog();
  }

  @Post('admin/billers')
  @Can(RolePolicy, 'admin')
  create(@Body({ schema: createBillerSchema }) dto: CreateBillerDto, @CurrentUser() u: AuthenticatedUser) {
    return this.catalog.createBiller(dto, u);
  }

  @Patch('admin/billers/:billerId')
  @Can(RolePolicy, 'admin')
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
  enable(
    @Param('billerId', ParseUUIDPipe) id: string,
    @Body({ schema: reasonBodySchema }) dto: ReasonBodyDto,
    @CurrentUser() u: AuthenticatedUser,
  ) {
    return this.catalog.setBillerActive(id, true, dto.reason, u);
  }

  @Post('admin/billers/:billerId/services')
  @Can(RolePolicy, 'admin')
  addService(
    @Param('billerId', ParseUUIDPipe) id: string,
    @Body({ schema: createServiceSchema }) dto: CreateServiceDto,
    @CurrentUser() u: AuthenticatedUser,
  ) {
    return this.catalog.addService(id, dto, u);
  }

  @Patch('admin/biller-services/:serviceId')
  @Can(RolePolicy, 'admin')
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
  enableService(
    @Param('serviceId', ParseUUIDPipe) id: string,
    @Body({ schema: reasonBodySchema }) dto: ReasonBodyDto,
    @CurrentUser() u: AuthenticatedUser,
  ) {
    return this.catalog.setServiceActive(id, true, dto.reason, u);
  }
}