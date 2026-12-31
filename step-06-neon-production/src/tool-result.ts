export type ToolErrorResult = {
  content: Array<{ type: "text"; text: string }>;
  isError: true;
};

/** A short, safe error for MCP clients; details stay in operator logs. */
export function toolError(message: string): ToolErrorResult {
  return {
    content: [{ type: "text", text: message }],
    isError: true,
  };
}

export function safeErrorDetails(cause: unknown): { errorName: string; sqlState?: string } {
  const errorName = cause instanceof Error ? cause.name : typeof cause;
  const rawCode =
    typeof cause === "object" && cause !== null && "code" in cause
      ? (cause as { code?: unknown }).code
      : undefined;
  const sqlState =
    typeof rawCode === "string" && /^[0-9A-Z]{5}$/u.test(rawCode) ? rawCode : undefined;
  return sqlState ? { errorName, sqlState } : { errorName };
}

/**
 * Logs only safe metadata (never a driver message, SQL, parameters, rows,
 * hostname or connection string) and returns a message with a reference ID.
 */
export function databaseToolError(
  tool: string,
  operation: string,
  cause: unknown,
  userMessage: string,
): ToolErrorResult {
  const referenceId = crypto.randomUUID();
  console.error(
    JSON.stringify({
      event: "sales_tool_error",
      tool,
      operation,
      referenceId,
      ...safeErrorDetails(cause),
    }),
  );
  return toolError(`${userMessage} Reference ID: ${referenceId}.`);
}
