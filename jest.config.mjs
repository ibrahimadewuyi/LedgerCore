const shared = { transform: { '^.+\\.ts$': 'ts-jest' } };

// Run through `npm test`. Prisma's client loads its query compiler with import(), which Jest allows only
// with Node's --experimental-vm-modules.
export default {
  projects: [
    // Role tests alter roles, which a whole server shares, so each file starts its own server.
    { ...shared, displayName: 'provision', testMatch: ['<rootDir>/db/test/*.test.ts'] },
    // Schema tests share one server. It is migrated once, and each file gets its own copy of the database.
    {
      ...shared,
      displayName: 'schema',
      testMatch: ['<rootDir>/db/test/schema/*.test.ts'],
      globalSetup: '<rootDir>/db/test/schema/setup.ts',
      globalTeardown: '<rootDir>/db/test/schema/teardown.ts',
      // The generated Prisma client imports its own TypeScript files with a .js extension.
      moduleNameMapper: { '^(\\.{1,2}/.*)\\.js$': '$1' },
    },
    // API tests share that server too: Jest runs a setup file once for all projects that name it. A file that
    // stops the server or changes its roles starts its own.
    {
      displayName: 'api',
      testMatch: ['<rootDir>/apps/api/test/**/*.test.ts'],
      globalSetup: '<rootDir>/db/test/schema/setup.ts',
      globalTeardown: '<rootDir>/db/test/schema/teardown.ts',
      // NestJS 12 is published only as ES modules, so these files run as ES modules, as in production.
      extensionsToTreatAsEsm: ['.ts'],
      transform: { '^.+\\.ts$': ['ts-jest', { useESM: true, tsconfig: '<rootDir>/apps/api/tsconfig.json' }] },
    },
  ],
  // Several test files start their own PostgreSQL server, so limit how many start together.
  maxWorkers: 4,
  verbose: true,
  testTimeout: 120_000,
};
