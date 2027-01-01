import { randomInt } from 'node:crypto';
import { Injectable } from '@nestjs/common';

@Injectable()
export class AccountNumbers {
  /** 10 digits, never starting with 0. Random, so a number reveals neither how many accounts exist nor another number. */
  next(): string {
    return String(randomInt(1_000_000_000, 10_000_000_000));
  }
}
