import type { ConfigStore } from "./config.js";
import { normalizeHost, passwordFromSerial } from "./domain.js";
import type { CredentialStore } from "./types.js";

export class SetupRequiredError extends Error {
  override readonly name = "SetupRequiredError";
}

export interface SetupPrompts {
  askIp(defaultIp?: string): Promise<string>;
  askSerial(): Promise<string>;
}

export interface ConnectionSettings {
  ip: string;
  serial: string;
  credentialPersisted: boolean;
  setupPerformed: boolean;
}

interface EnsureConnectionOptions {
  config: ConfigStore;
  credentials: CredentialStore;
  prompts: SetupPrompts;
  interactive: boolean;
  forceSetup: boolean;
  authenticate(ip: string, password: string): Promise<void>;
}

interface PersistenceAwareStore extends CredentialStore {
  readonly isPersistent: boolean;
}

function hasPersistenceStatus(
  store: CredentialStore,
): store is PersistenceAwareStore {
  return (
    "isPersistent" in store &&
    typeof (store as { isPersistent?: unknown }).isPersistent === "boolean"
  );
}

function credentialIsPersistent(store: CredentialStore): boolean {
  return hasPersistenceStatus(store) ? store.isPersistent : true;
}

export async function ensureConnection(
  options: EnsureConnectionOptions,
): Promise<ConnectionSettings> {
  const savedConfig = options.config.load();
  const savedSerial = options.credentials.getSerial();

  if (!options.forceSetup && savedConfig && savedSerial) {
    return {
      ip: savedConfig.ip,
      serial: savedSerial,
      credentialPersisted: credentialIsPersistent(options.credentials),
      setupPerformed: false,
    };
  }

  if (!options.interactive) {
    throw new SetupRequiredError(
      "Configuration or credentials are missing. Run `sunpower-monitor setup` in an interactive terminal.",
    );
  }

  const shouldPromptForIp = options.forceSetup || !savedConfig;
  const shouldPromptForSerial = options.forceSetup || !savedSerial;
  const enteredIp = shouldPromptForIp
    ? await options.prompts.askIp(savedConfig?.ip)
    : savedConfig.ip;
  const enteredSerial = shouldPromptForSerial
    ? await options.prompts.askSerial()
    : savedSerial;
  const ip = normalizeHost(enteredIp);
  const serial = enteredSerial.trim();
  const password = passwordFromSerial(serial);

  await options.authenticate(ip, password);
  options.config.save({ version: 1, ip });
  options.credentials.setSerial(serial);

  return {
    ip,
    serial,
    credentialPersisted: credentialIsPersistent(options.credentials),
    setupPerformed: true,
  };
}
