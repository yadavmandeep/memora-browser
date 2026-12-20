// Passkeys on the Chrome engine through the CDP WebAuthn domain: a virtual CTAP2 platform authenticator
// with resident keys and user verification, so sites that offer passkey sign-up/sign-in work without a
// physical device. Credentials live in the browser process; private keys are never returned.
import { cdpFor, type CdpSessionLike, type PageLike } from '../live/chrome-page.js';

export interface VirtualAuthenticatorOptions {
  protocol?: 'ctap2' | 'u2f';
  ctap2Version?: 'ctap2_0' | 'ctap2_1';
  transport?: 'internal' | 'usb' | 'nfc' | 'ble' | 'cable' | 'hybrid';
  hasResidentKey?: boolean;
  hasUserVerification?: boolean;
  isUserVerified?: boolean;
  automaticPresenceSimulation?: boolean;
}

export interface PasskeyInfo {
  credentialId: string;
  rpId?: string;
  resident: boolean;
  userHandle?: string;
  signCount: number;
}

export class PasskeyManager {
  private session: CdpSessionLike | null = null;
  private page: PageLike | null = null;
  private authenticatorId: string | null = null;

  get enabled(): boolean { return !!this.authenticatorId; }

  async enable(page: PageLike, opts: VirtualAuthenticatorOptions = {}): Promise<string> {
    if (this.authenticatorId && this.page === page) return this.authenticatorId;
    await this.remove();
    const session = await cdpFor(page);
    // enableUI false: no native account chooser; the virtual authenticator answers directly
    await session.send('WebAuthn.enable', { enableUI: false });
    const { authenticatorId } = await session.send('WebAuthn.addVirtualAuthenticator', {
      options: {
        protocol: opts.protocol ?? 'ctap2',
        ctap2Version: opts.ctap2Version ?? 'ctap2_1',
        transport: opts.transport ?? 'internal',
        hasResidentKey: opts.hasResidentKey ?? true,
        hasUserVerification: opts.hasUserVerification ?? true,
        isUserVerified: opts.isUserVerified ?? true,
        automaticPresenceSimulation: opts.automaticPresenceSimulation ?? true,
      },
    });
    this.session = session;
    this.page = page;
    this.authenticatorId = authenticatorId;
    return authenticatorId;
  }

  async list(): Promise<PasskeyInfo[]> {
    if (!this.session || !this.authenticatorId) return [];
    const { credentials } = await this.session.send('WebAuthn.getCredentials', { authenticatorId: this.authenticatorId });
    // Strip privateKey (and large blobs): only identifiers leave this function
    return (credentials || []).map((c: any) => ({
      credentialId: c.credentialId,
      rpId: c.rpId,
      resident: !!c.isResidentCredential,
      userHandle: c.userHandle,
      signCount: c.signCount ?? 0,
    }));
  }

  async remove(): Promise<boolean> {
    if (!this.session || !this.authenticatorId) return false;
    const s = this.session, id = this.authenticatorId;
    this.session = null; this.page = null; this.authenticatorId = null;
    await s.send('WebAuthn.removeVirtualAuthenticator', { authenticatorId: id }).catch(() => {});
    await s.send('WebAuthn.disable').catch(() => {});
    await s.detach?.().catch(() => {});
    return true;
  }
}
