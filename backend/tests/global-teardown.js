/** Jest globalTeardown: stops the fake Cloudflare Workers AI API started by global-setup.js. */
module.exports = async () => {
  const fake = globalThis.__DOCUMIND_FAKE_CLOUDFLARE__;
  if (fake) await fake.close();
};
