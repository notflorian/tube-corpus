export const captionScope = 'https://www.googleapis.com/auth/youtube.force-ssl';

type AuthorizationStatus = 'authorized' | 'auth_required' | 'consent_refused';

interface Identity {
  getAuthToken(options: chrome.identity.TokenDetails): Promise<chrome.identity.GetAuthTokenResult>;
  removeCachedAuthToken(options: { token: string }): Promise<void>;
}

/** A silent token lookup failed for a reason that does not withdraw consent, such as a lost connection. */
export class TransientAuthorizationFailure extends Error {}

// Chrome reports token lookup failures only as messages whose wording varies between versions, such as
// 'OAuth2 not granted or revoked.', 'The user is not signed in.', 'The user did not approve access.' or
// 'User interaction required.' or 'The user turned off browser signin'. Match their stable keywords; any other
// failure keeps the grant as transient.
const consentLoss = /not granted|revoked|not signed in|signed out|turned off browser signin|did not approve|denied|rejected|interaction required|invalid_grant|scope/i;

/** Internal transport dependency. Tokens never enter acquisition results. */
export interface CaptionAuthorization {
  /** Null when the grant is absent or lost. Throws TransientAuthorizationFailure when only the lookup failed. */
  currentToken(): Promise<string | null>;
  /** Whether the token still belongs to the active grant. Check it before each request that would send it. */
  isCurrent(token: string): boolean;
  expired(token: string): Promise<void>;
}

export class ChromeCaptionAuthorization implements CaptionAuthorization {
  /** Tokens obtained under the active operator grant. They are held in memory only and never persisted. */
  private grant: Set<string> | null = null;
  /**
   * Changes with every operator decision and every revocation of the active grant, so a slower earlier lookup
   * or interactive decision cannot override a newer authorization state.
   */
  private generation = 0;

  constructor(private readonly identity: Identity | undefined = globalThis.chrome?.identity) {}

  /** Whether an operator grant is held, read without starting a token lookup. */
  get authorized(): boolean {
    return this.grant !== null;
  }

  /** Invoke only from an operator action explaining caption access. */
  async authorize(): Promise<AuthorizationStatus> {
    const generation = ++this.generation;
    this.grant = null;
    // A newer decision or a revocation during the prompt supersedes this decision: it grants nothing and reports no grant.
    const current = () => generation === this.generation;
    try {
      if (!this.identity) return 'auth_required';
      const result = await this.identity.getAuthToken({ interactive: true, scopes: [captionScope], enableGranularPermissions: true });
      if (!current()) return 'auth_required';
      if (result.grantedScopes && !result.grantedScopes.includes(captionScope)) return 'consent_refused';
      if (!result.token) return 'auth_required';
      this.grant = new Set([result.token]);
      return 'authorized';
    } catch (error) {
      if (!current()) return 'auth_required';
      // Chrome reports refusal as a message rather than a structured error code.
      return error instanceof Error && /user (?:did not approve|denied|rejected)/i.test(error.message)
        ? 'consent_refused' : 'auth_required';
    }
  }

  async currentToken(): Promise<string | null> {
    if (!this.grant || !this.identity) return null;
    const generation = this.generation;
    let token: string | null = null;
    let transient = false;
    try {
      const result = await this.identity.getAuthToken({ interactive: false, scopes: [captionScope] });
      if (result.token && (!result.grantedScopes || result.grantedScopes.includes(captionScope))) token = result.token;
    } catch (error) {
      // A new interactive grant must always originate in the operator UI. The raw message is never kept.
      transient = !(error instanceof Error && consentLoss.test(error.message));
    }
    // A grant, refusal or revocation during the lookup makes its result stale, even a valid token that may belong
    // to a revoked or refused grant: it is never used and never revokes the newer authorization state.
    if (generation !== this.generation || !this.grant) return null;
    if (transient) throw new TransientAuthorizationFailure();
    if (!token) {
      this.revoke();
      return null;
    }
    this.grant.add(token);
    return token;
  }

  isCurrent(token: string): boolean {
    return this.grant?.has(token) ?? false;
  }

  async expired(token: string): Promise<void> {
    // Only a rejected token of the active grant revokes it. A late rejection of a token from an earlier grant
    // keeps a renewed grant whose tokens differ; the rejected token is evicted from Chrome's cache either way.
    if (this.isCurrent(token)) this.revoke();
    await this.identity?.removeCachedAuthToken({ token });
  }

  private revoke(): void {
    this.generation++;
    this.grant = null;
  }
}
