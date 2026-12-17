/** Never enable live radio via a public build-time environment variable. */
export function radioPilotEnabled(
  mode: string = process.env.NODE_ENV,
  flag = process.env.ROOM_RADIO_LIVE,
) {
  return (mode === "development" || mode === "test") && flag === "true";
}
