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
  ],
  // Several test files start their own PostgreSQL server, so limit how many start together.
  maxWorkers: 4,
  verbose: true,
  testTimeout: 120_000,
};
