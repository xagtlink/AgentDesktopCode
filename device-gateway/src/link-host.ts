// Desktop supervisors opt in explicitly. Keep the existing Windows launcher compatible.
export const linkHost = (): boolean =>
  process.env.DEVICE_GATEWAY_LINK_HOST === '1' || process.env.DEVICE_GATEWAY_WINDOWS_LINK === '1';
