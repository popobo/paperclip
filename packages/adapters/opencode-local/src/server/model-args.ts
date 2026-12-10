/**
 * OpenCode 2.x removed the `run --variant` flag; the variant now rides on the
 * model string as `provider/model#variant` (see `opencode run --help`).
 * A model that already carries a `#variant` suffix wins over the configured one.
 */
export function openCodeModelArg(model: string, variant: string): string {
  const trimmedModel = model.trim();
  const trimmedVariant = variant.trim();
  if (!trimmedVariant || trimmedModel.includes("#")) return trimmedModel;
  return `${trimmedModel}#${trimmedVariant}`;
}
