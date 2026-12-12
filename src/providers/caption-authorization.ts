export const captionScope = 'https://www.googleapis.com/auth/youtube.force-ssl';

type AuthorizationStatus = 'authorized' | 'auth_required' | 'consent_refused';

interface Identity {
  getAuthToken(options: chrome.identity.TokenDetails): Promise<chrome.identity.GetAuthTokenResult>;
  removeCachedAuthToken(options: { token: string }): Promise<void>;
}

/** Internal transport dependency. Tokens never enter acquisition results. */
export interface CaptionAuthorization {
  currentToken(): Promise<string | null>;
  expired(token: string): Promise<void>;
}

export class ChromeCaptionAuthorization implements CaptionAuthorization {
  private authorized = false;

  constructor(private readonly identity: Identity | undefined = globalThis.chrome?.identity) {}

  /** Invoke only from an operator action explaining caption access. */
  async authorize(): Promise<AuthorizationStatus> {
    this.authorized = false;
    try {
      if (!this.identity) return 'auth_required';
      const result = await this.identity.getAuthToken({ interactive: true, scopes: [captionScope], enableGranularPermissions: true });
      if (result.grantedScopes && !result.grantedScopes.includes(captionScope)) return 'consent_refused';
      if (!result.token) return 'auth_required';
      this.authorized = true;
      return 'authorized';
    } catch (error) {
      // Chrome reports refusal as a message rather than a structured error code.
      return error instanceof Error && /user (?:did not approve|denied|rejected)/i.test(error.message)
        ? 'consent_refused' : 'auth_required';
    }
  }

  async currentToken(): Promise<string | null> {
    if (!this.authorized || !this.identity) return null;
    try {
      const result = await this.identity.getAuthToken({ interactive: false, scopes: [captionScope] });
      if (result.token && (!result.grantedScopes || result.grantedScopes.includes(captionScope))) return result.token;
    } catch {
      // A new interactive grant must always originate in the operator UI.
    }
    this.authorized = false;
    return null;
  }

  async expired(token: string): Promise<void> {
    this.authorized = false;
    await this.identity?.removeCachedAuthToken({ token });
  }
}
