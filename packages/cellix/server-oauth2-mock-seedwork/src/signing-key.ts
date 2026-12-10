import { exportJWK, generateKeyPair } from 'jose';

/**
 * Creates the RS256 key pair the mock issuer signs tokens with, plus its public JWK for the JWKS endpoint and the public key for verifying bearer tokens.
 * RS256 is the algorithm OIDC clients must support, so the mock uses it to match real identity providers.
 * Keep this file limited to key generation: it is excluded from Snyk Code's post-quantum crypto rule in `.snyk`.
 */
export async function generateSigningKey() {
	const { publicKey, privateKey } = await generateKeyPair('RS256');
	const publicJwk = await exportJWK(publicKey);
	publicJwk.use = 'sig';
	publicJwk.alg = 'RS256';
	publicJwk.kid = publicJwk.kid || 'mock-key';
	return { publicKey, privateKey, publicJwk };
}
