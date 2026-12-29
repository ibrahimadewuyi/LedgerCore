import { defineConfig } from 'prisma/config';

export default defineConfig({
  schema: 'db/schema.prisma',
  migrations: { path: 'db/migrations' },
  // Migrations run as ledgercore_owner. Empty when unset, because generating the client needs no database.
  datasource: { url: process.env.MIGRATION_DATABASE_URL ?? '' },
});
