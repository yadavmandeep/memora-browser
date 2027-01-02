// CLI wiring for the Phase 3 features (docs/PHASE3_INTEGRATION.md): Web Bot Auth signing for every
// server mode, and the Phase 3 MCP tool module (credential vault, OTP inbox, live view, payments).
import fs from 'node:fs';
import type http from 'node:http';
import { createServer } from '../network/http-server.js';
import path from 'node:path';
import type { Command } from 'commander';
import type { NetworkOptions } from '../types/index.js';
import { outputRoot } from '../engine/output-paths.js';
import { createDirectoryHandler, createRequestSigner, type RequestSigner } from '../auth/web-bot-auth.js';
import {
  CredentialVault, EncryptedFileCredentialProvider, EnvCredentialProvider, bitwardenProvider, onePasswordProvider, type CredentialProvider,
} from '../auth/credentials.js';
import { FileOtpInbox, HttpOtpInbox, type OtpInbox } from '../auth/otp-inbox.js';
import { PaymentService } from '../payments/pay.js';
import { PaymentLedger, type PaymentPolicy } from '../payments/policy.js';
import { FakePaymentSigner } from '../payments/signer.js';
import { createPhase3Tools } from '../mcp/phase3-tools.js';
import type { ToolModule } from '../mcp/tool-module.js';

// Web Bot Auth: shared by every server mode (MCP, CDP, WebDriver, --eval)
export function addWebBotAuthOptions(cmd: Command): Command {
  return cmd
    .option('--wba-key <file>', 'Web Bot Auth: sign every request with this Ed25519 private key (PEM or JWK file; or set ORBIS_WBA_KEY / ORBIS_WBA_KEY_FILE)')
    .option('--wba-agent <url>', 'Web Bot Auth: https URL of your key directory, sent in Signature-Agent (enables signing; a fresh key is used when no key is given)')
    .option('--wba-serve <port>', 'Web Bot Auth: serve the signed key directory (/.well-known/http-message-signatures-directory) on this local port');
}

export function addPhase3Options(cmd: Command): Command {
  return cmd
    .option('--credentials <file>', 'MCP: encrypted credentials file for memora_vault_fill (default: .orbis/credentials.json; passphrase from ORBIS_CREDENTIALS_PASSPHRASE)')
    .option('--1password', 'MCP: let memora_vault_fill read op://vault/item/field references through the 1Password CLI (op)')
    .option('--bitwarden', 'MCP: let memora_vault_fill read bw:item/field references through the Bitwarden CLI (bw, BW_SESSION)')
    .option('--secret-bindings <json|file>', 'MCP: secret reference pattern -> origins it may be filled on, e.g. {"env:GITHUB_*":["https://github.com"]}')
    .option('--otp-url <url>', 'MCP: memora_otp polls this URL for emailed / texted codes (JSON list of messages)')
    .option('--otp-auth <value>', 'MCP: Authorization header value for --otp-url')
    .option('--otp-file <file>', 'MCP: memora_otp reads codes appended to this file (JSON Lines or text)')
    .option('--live-port <port>', 'MCP: port for memora_live (127.0.0.1 only; default: any free port)')
    .option('--live-takeover', 'MCP: memora_live lets the person click and type into the page by default (Chrome engine)')
    .option('--ffmpeg <path>', 'MCP: ffmpeg binary for memora_record_video MP4 output (default: ffmpeg on PATH, or ORBIS_FFMPEG)')
    .option('--payment-policy <file>', 'MCP: enable memora_pay with this spending policy (JSON); every payment still needs a person\'s approval');
}

// Sets network.requestSigner when signing is asked for; serves the key directory with --wba-serve
export function applyWebBotAuth(opts: any, network: NetworkOptions): RequestSigner | undefined {
  const wanted = opts.wbaAgent || opts.wbaKey || process.env.ORBIS_WBA_KEY || process.env.ORBIS_WBA_KEY_FILE;
  if (!wanted) {
    if (opts.wbaServe) throw new Error('--wba-serve needs signing turned on (--wba-agent, --wba-key or ORBIS_WBA_KEY)');
    return undefined;
  }
  const signer = createRequestSigner({ keys: opts.wbaKey ? { file: String(opts.wbaKey) } : undefined, signatureAgent: opts.wbaAgent });
  network.requestSigner = signer;
  if (opts.wbaServe !== undefined) {
    const port = Number(opts.wbaServe);
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`Invalid --wba-serve "${opts.wbaServe}": expected a port number`);
    const handler = createDirectoryHandler(signer.keyRing);
    const server = createServer((q, r) => { if (!handler(q, r)) r.writeHead(404).end(); });
    server.listen(port, '127.0.0.1', () => {
      const addr = server.address();
      process.stderr.write(`[Orbis] Web Bot Auth key directory on http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : port}/.well-known/http-message-signatures-directory (put it behind the https host named in --wba-agent)\n`);
    });
    server.unref();
  }
  process.stderr.write(`[Orbis] Web Bot Auth: signing requests with key ${signer.keyRing.active().keyid}${opts.wbaAgent ? ` (Signature-Agent ${opts.wbaAgent})` : ''}\n`);
  return signer;
}

function readJsonOption(value: string, flag: string): any {
  const text = fs.existsSync(value) ? fs.readFileSync(value, 'utf8') : value;
  try {
    return JSON.parse(text);
  } catch (e: any) {
    throw new Error(`Invalid ${flag}: expected JSON or a JSON file (${e?.message || e})`);
  }
}

export function credentialsFile(opts: any): string {
  return opts.credentials ? String(opts.credentials) : path.join(outputRoot(), 'credentials.json');
}

// The Phase 3 tool module for the MCP server. Sets network.onResponse so 402s the engines see are quoted
// without another request.
export function buildPhase3Module(opts: any, network: NetworkOptions, signer?: RequestSigner): ToolModule {
  const providers: CredentialProvider[] = [
    new EnvCredentialProvider(),
    new EncryptedFileCredentialProvider(credentialsFile(opts)),
    ...(opts['1password'] || opts['1Password'] ? [onePasswordProvider()] : []),
    ...(opts.bitwarden ? [bitwardenProvider({ env: process.env.BW_SESSION ? { BW_SESSION: process.env.BW_SESSION } : undefined })] : []),
  ];
  const bindings = opts.secretBindings ? readJsonOption(String(opts.secretBindings), '--secret-bindings') : undefined;
  if (bindings !== undefined && (!bindings || typeof bindings !== 'object' || Array.isArray(bindings))) throw new Error('--secret-bindings must map reference patterns to arrays of origins');
  const vault = new CredentialVault({ providers, bindings });

  let otpInbox: OtpInbox | undefined;
  if (opts.otpUrl) otpInbox = new HttpOtpInbox({ url: String(opts.otpUrl), headers: opts.otpAuth ? { Authorization: String(opts.otpAuth) } : undefined });
  else if (opts.otpFile) otpInbox = new FileOtpInbox({ file: String(opts.otpFile) });

  let payments: PaymentService | undefined;
  if (opts.paymentPolicy) {
    const policy = readJsonOption(String(opts.paymentPolicy), '--payment-policy') as PaymentPolicy;
    payments = new PaymentService({
      policy,
      // Only the test signer ships with Orbis; a wallet signer is plugged in from code
      signer: new FakePaymentSigner(),
      ledger: new PaymentLedger({ persist: true }),
      requestSigner: signer,
      // No `approve` here: memora_pay asks the person through the MCP server's confirmation channel
    });
    const svc = payments;
    const previous = network.onResponse;
    network.onResponse = (r) => { previous?.(r); svc.observe(r); };
  }

  let livePort: number | undefined;
  if (opts.livePort !== undefined) {
    livePort = Number(opts.livePort);
    if (!Number.isInteger(livePort) || livePort < 0 || livePort > 65535) throw new Error(`Invalid --live-port "${opts.livePort}"`);
  }
  return createPhase3Tools({
    vault,
    otpInbox,
    payments,
    live: {
      port: livePort,
      takeover: !!opts.liveTakeover,
      ...(opts.ffmpeg ? { ffmpeg: String(opts.ffmpeg) } : {}),
      // The viewer URL is for the person running Orbis; stderr is their terminal / the client's log
      onUrl: (u) => process.stderr.write(`[Orbis] live view: ${u}\n`),
    },
  });
}

// `orbis credentials set <entry>`: values are typed at a hidden prompt, never taken from argv (shell history)
let pipedLines: string[] | null = null;
export async function promptHidden(question: string): Promise<string> {
  const stdin = process.stdin;
  if (!stdin.isTTY) {
    // Piped input: one line per value, in order
    if (!pipedLines) {
      const chunks: Buffer[] = [];
      for await (const c of stdin) chunks.push(c as Buffer);
      pipedLines = Buffer.concat(chunks).toString('utf8').split(/\r?\n/);
    }
    return pipedLines.shift() ?? '';
  }
  process.stderr.write(question);
  return new Promise((resolve, reject) => {
    let value = '';
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    const done = (err?: Error) => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.removeListener('data', onData);
      process.stderr.write('\n');
      if (err) reject(err); else resolve(value);
    };
    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') return done();
        if (ch === '\u0003') return done(new Error('cancelled'));
        if (ch === '\u007f' || ch === '\b') value = value.slice(0, -1);
        else value += ch;
      }
    };
    stdin.on('data', onData);
  });
}
