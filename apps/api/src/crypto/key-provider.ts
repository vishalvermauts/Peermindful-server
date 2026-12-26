import type { Config } from "../config.js";
import { DevKeyProvider, type KeyProvider } from "./envelope.js";
import { KmsKeyProvider } from "./kms.js";

/** The key provider the configuration names, or undefined for KEY_PROVIDER=none (never accepted in production). */
export function createKeyProvider(config: Config): KeyProvider | undefined {
  if (config.keyProvider === "aws_kms") return new KmsKeyProvider({ keyArn: config.awsKmsKeyArn as string });
  if (config.keyProvider === "dev") return new DevKeyProvider(config.devKekBase64, config.nodeEnv);
  return undefined;
}
