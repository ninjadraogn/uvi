// Fork build hygiene: auto-update publish feeds are permanently disabled.
export default function updateFeeds() {
  return {
    mac: { publish: null },
    win: { publish: null },
    linux: { publish: null },
  };
}
