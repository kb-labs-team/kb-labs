export async function execute(_ctx, input) {
  const secret = input.flags.secret;
  throw new Error(`journey fixture outer failure ${secret}`, {
    cause: new Error(`journey fixture nested cause ${secret}`),
  });
}
