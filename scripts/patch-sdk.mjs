export function patchSdkDispatch(edits, source, call, operationPlan, operationKey) {
  const [responseType, errorType, throwType] = call.typeArguments;
  const receiver = call.expression.expression;
  edits.push({ start: errorType.getStart(source), end: errorType.end, text: "unknown" });
  edits.push({ start: throwType.getStart(source), end: throwType.end, text: "false" });
  edits.push({ start: receiver.getStart(source), end: receiver.end, text: "exactClient" });
  edits.push({
    start: call.getStart(source), end: call.getStart(source),
    text: `withExactResponse<Client, ${responseType.getText(source)}, ThrowOnError>(${receiver.getText(source)}, (exactClient, exactTransport) => `,
  });
  edits.push({
    start: call.end, end: call.end,
    text: `, ${operationPlan}, exactOptions, exactRequest.fetch, ${JSON.stringify(operationKey)})`,
  });
}
