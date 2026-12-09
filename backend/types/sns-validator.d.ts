// Types for sns-validator 0.3.6 (github.com/aws/aws-js-sns-message-validator),
// which ships none. Mapped in jsconfig.json "paths" so the typecheck uses this
// interface instead of type-checking the package's own JavaScript.
declare class MessageValidator {
  /**
   * @param hostPattern which SigningCertURL hosts to trust; defaults to
   *   /^sns\.[a-zA-Z0-9\-]{3,}\.amazonaws\.com(\.cn)?$/
   * @param encoding the string-to-sign encoding; defaults to "utf8"
   */
  constructor(hostPattern?: RegExp, encoding?: string);
  /** Verifies an SNS message's signature; calls back with an Error when it is invalid. */
  validate(
    hash: string | Record<string, unknown>,
    cb: (err: Error | null, message?: Record<string, unknown>) => void,
  ): void;
}
export default MessageValidator;
