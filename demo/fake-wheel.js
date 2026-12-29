// SPDX-License-Identifier: LicenseRef-MIT-Credit
/**
 * A pretend G29 for `?fake=1`: it takes the same bytes a real one would and moves a pretend rim, so the page can be tried
 * without a wheel. It stands in for navigator.hid.
 */
export function createFakeWheel() {
  /** What the last commands left the wheel doing: force −1..1 (+ right), rev light mask, rotation (degrees) */
  const state = { force: 0, lights: 0, rotation: 900 };
  const device = {
    opened: false,
    vendorId: 0x046d,
    productId: 0xc24f,
    productName: "Pretend G29 (demo mode)",
    collections: [
      {
        usagePage: 0x01,
        usage: 0x04,
        inputReports: [{ reportId: 0, items: [{ usages: [0x00010030], reportSize: 16, reportCount: 1, logicalMinimum: 0, logicalMaximum: 65535 }] }],
        outputReports: [{ reportId: 0, items: [{ usages: [0xff000001], reportSize: 8, reportCount: 7, logicalMinimum: 0, logicalMaximum: 255 }] }],
      },
    ],
    async open() {
      this.opened = true;
    },
    async close() {
      this.opened = false;
      state.force = 0;
    },
    async sendReport(_reportId, data) {
      if (data[0] === 0x11) state.force = Math.max(-1, (0x80 - data[2]) / 127);
      else if (data[0] === 0x13) state.force = 0;
      else if (data[0] === 0xf8 && data[1] === 0x12) state.lights = data[2];
      else if (data[0] === 0xf8 && data[1] === 0x81) state.rotation = data[2] | (data[3] << 8);
    },
    async sendFeatureReport() {},
    async receiveFeatureReport() {
      return new DataView(new ArrayBuffer(0));
    },
  };
  const hid = {
    requestDevice: async () => [device],
    getDevices: async () => [],
    addEventListener() {},
    removeEventListener() {},
  };
  return { hid, state };
}
