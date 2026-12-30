import { Module } from '@nestjs/common';
import { ConnectionCheck } from './connection-check.ts';
import { PrismaService } from './prisma.service.ts';
import { TransactionRunner } from './transaction-runner.ts';

@Module({
  providers: [ConnectionCheck, PrismaService, TransactionRunner],
  exports: [ConnectionCheck, PrismaService, TransactionRunner],
})
export class DatabaseModule {}
