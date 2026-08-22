import type { CredentialStore } from "./types.js";

export const KEYRING_SERVICE = "sunpower-monitor";
export const KEYRING_ACCOUNT = "pvs-serial";

interface KeyringEntry {
  getPassword(): string | null;
  setPassword(password: string): void;
  deleteCredential(): boolean;
}

type KeyringEntryFactory = (service: string, account: string) => KeyringEntry;

export class NativeCredentialStore implements CredentialStore {
  private readonly entry: KeyringEntry;

  constructor(createEntry: KeyringEntryFactory) {
    this.entry = createEntry(KEYRING_SERVICE, KEYRING_ACCOUNT);
  }

  getSerial(): string | undefined {
    return this.entry.getPassword() ?? undefined;
  }

  setSerial(serial: string): void {
    this.entry.setPassword(serial);
  }

  deleteSerial(): void {
    this.entry.deleteCredential();
  }
}

export class MemoryCredentialStore implements CredentialStore {
  private serial: string | undefined;

  constructor(serial?: string) {
    this.serial = serial;
  }

  getSerial(): string | undefined {
    return this.serial;
  }

  setSerial(serial: string): void {
    this.serial = serial;
  }

  deleteSerial(): void {
    this.serial = undefined;
  }
}

export class ResilientCredentialStore implements CredentialStore {
  private volatileSerial: string | undefined;
  private native: CredentialStore | undefined;

  constructor(native?: CredentialStore) {
    this.native = native;
  }

  get isPersistent(): boolean {
    return this.native !== undefined;
  }

  getSerial(): string | undefined {
    if (!this.native) {
      return this.volatileSerial;
    }
    try {
      return this.native.getSerial() ?? this.volatileSerial;
    } catch {
      this.native = undefined;
      return this.volatileSerial;
    }
  }

  setSerial(serial: string): void {
    this.volatileSerial = serial;
    if (!this.native) {
      return;
    }
    try {
      this.native.setSerial(serial);
    } catch {
      this.native = undefined;
    }
  }

  deleteSerial(): void {
    this.volatileSerial = undefined;
    if (!this.native) {
      return;
    }
    try {
      this.native.deleteSerial();
    } catch {
      this.native = undefined;
    }
  }
}

export async function createCredentialStore(): Promise<ResilientCredentialStore> {
  try {
    const { Entry } = await import("@napi-rs/keyring");
    return new ResilientCredentialStore(
      new NativeCredentialStore(
        (service, account) => new Entry(service, account),
      ),
    );
  } catch {
    return new ResilientCredentialStore();
  }
}
