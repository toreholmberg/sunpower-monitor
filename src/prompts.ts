import { input, password } from "@inquirer/prompts";

import { normalizeHost, passwordFromSerial } from "./domain.js";
import type { SetupPrompts } from "./setup.js";

interface PromptFunctions {
  input: typeof input;
  password: typeof password;
}

function validationMessage(validate: () => void): true | string {
  try {
    validate();
    return true;
  } catch (error) {
    return error instanceof Error ? error.message : "Invalid value.";
  }
}

export function createSetupPrompts(
  promptFunctions: PromptFunctions = { input, password },
): SetupPrompts {
  return {
    askIp(defaultIp) {
      return promptFunctions.input({
        message: "PVS Wi-Fi IP",
        ...(defaultIp ? { default: defaultIp } : {}),
        validate: (value) => validationMessage(() => normalizeHost(value)),
      });
    },
    askSerial() {
      return promptFunctions.password({
        message: "Full PVS serial",
        mask: "*",
        validate: (value) => validationMessage(() => passwordFromSerial(value)),
      });
    },
  };
}
