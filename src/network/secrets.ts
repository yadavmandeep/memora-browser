// Values typed with fillSecret (vault passwords, TOTP/OTP codes). Every place that writes page traffic or
// page state somewhere a person or the model can read (network log, HAR, Flight Recorder files, tool
// output) runs its text through redact(), so a secret that ends up in a form post or a DOM attribute is
// replaced wherever it would have been shown.
export const SECRET_MASK = '••••';

function htmlEscape(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

export class SecretSet {
  private forms = new Set<string>();

  public add(secret: string): void {
    // One or two characters would redact ordinary text everywhere; such values are not secrets anyway
    if (!secret || secret.length < 3) return;
    const variants = [
      secret,
      encodeURIComponent(secret),
      // application/x-www-form-urlencoded (form posts): spaces as "+"
      new URLSearchParams({ v: secret }).toString().slice(2),
      JSON.stringify(secret).slice(1, -1),
      htmlEscape(secret),
      Buffer.from(secret).toString('base64'),
    ];
    for (const v of variants) if (v) this.forms.add(v);
  }

  public get size(): number {
    return this.forms.size;
  }

  public redact(text: string): string {
    if (!this.forms.size || !text) return text;
    let out = text;
    // Longest first, so an encoded form is not half-replaced by a shorter one it contains
    for (const f of [...this.forms].sort((a, b) => b.length - a.length)) {
      if (out.includes(f)) out = out.split(f).join(SECRET_MASK);
    }
    return out;
  }
}
