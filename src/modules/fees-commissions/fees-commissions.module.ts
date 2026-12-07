import { Module } from '@nestjs/common';
import { PromotionRepository } from './repositories/promotion.repository.js';

@Module({
  providers: [PromotionRepository],
  exports: [PromotionRepository],
})
export class FeesCommissionsModule {}
