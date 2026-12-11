// Standalone config for the Workers AI provider suites only (docs/DEPLOYMENT.md): no database,
// Redis or storage. It skips the global test-resource guard, so it is limited to these two
// suites and can never run one that truncates or deletes data (audit CI-03).
module.exports = {
  globalSetup: null,
  testEnvironment: 'node',
  testTimeout: 15000,
  testMatch: [
    '<rootDir>/tests/ai/cloudflare_providers.test.js',
    '<rootDir>/tests/ai/cloudflare_live.test.js',
  ],
};
