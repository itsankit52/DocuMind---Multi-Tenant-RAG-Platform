const minio = require('./src/storage/minio.service');

async function test() {
  const bucket = 'documind-documents';
  const key = `health-check/minio-test-${Date.now()}.txt`;
  const content = Buffer.from('DocuMind MinIO connection test');

  try {
    await minio.ensureBucketExists(bucket);
    console.log('1. Bucket check: PASS');

    await minio.uploadObject(key, content, 'text/plain', {}, bucket);
    console.log('2. Upload: PASS');

    const exists = await minio.objectExists(key, bucket);
    console.log('3. Object verification:', exists ? 'PASS' : 'FAIL');

    if (!exists) throw new Error('Uploaded object could not be verified');

    await minio.deleteObject(key, bucket);
    console.log('4. Cleanup: PASS');
  } catch (error) {
    console.error('MinIO test failed:', error.message);
    process.exitCode = 1;
  }
}

test();
