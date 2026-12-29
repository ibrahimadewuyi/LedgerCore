export default {
  roots: ['<rootDir>/db'],
  testMatch: ['**/*.test.ts'],
  transform: { '^.+\\.ts$': 'ts-jest' },
  // Most test files start their own PostgreSQL server, so limit how many start together.
  maxWorkers: 4,
  verbose: true,
  testTimeout: 120_000,
};
