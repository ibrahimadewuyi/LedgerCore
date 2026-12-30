// Prints a new signing key as a line for .env. Uses Node, because the openssl of macOS may not support Ed25519.
import { generateKeyPairSync } from 'node:crypto';

const { privateKey } = generateKeyPairSync('ed25519');
console.log(`JWT_PRIVATE_KEY=${privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64')}`);
