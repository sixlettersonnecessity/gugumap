// -*- coding: utf-8 -*-
// Lightweight COARE-style bulk air-sea flux: Monin-Obukhov stability,
// neutral exchange coefficients with roughness length, wind-speed-dependent
// drag, sensible/latent heat. Ported structural ideas from NOAA-PSL COARE 3.5/3.6
// (references/hydrology/COARE_coare35vn.py); this is a compact JS approximation.
'use strict';
const { qsat } = require('./betts_miller.js');
const RHO_A = 1.2, CP_A = 1004, LV = 2.5e6, K = 0.4, G = 9.81, SIGMA = 5.670374e-8;
function psi_m(z) { return z < 0 ? 2 * Math.log((1 + Math.pow(1 - 16 * z, 0.25)) / 2) + Math.log((1 + Math.pow(1 - 16 * z, 0.5)) / 2) - 2 * Math.atan(Math.pow(1 - 16 * z, 0.25)) + Math.PI / 2 : -5 * Math.min(z, 1); }
function psi_h(z) { return z < 0 ? 2 * Math.log((1 + Math.pow(1 - 16 * z, 0.5)) / 2) : -5 * Math.min(z, 1); }
function coareBulk(sstC, taC, u10, rh = 0.8) {
  const Ts = sstC + 273.15, Ta = taC + 273.15;
  const qs = qsat(Ts, 101325), qa = rh * qsat(Ta, 101325);
  const U = Math.max(1, u10);
  let cd = 1.15e-3, ch = 1.15e-3, ce = 1.15e-3, ustar = Math.sqrt(cd) * U, L = 1e9;
  for (let it = 0; it < 5; it++) {
    const dT = sstC - taC, dq = qs - qa;
    const wT = dT / Ta + 0.61 * dq;
    if (Math.abs(wT) > 1e-10) L = ustar * ustar * ustar / (K * G * wT);
    const zeta = Math.max(-5, Math.min(2, 10 / L));
    const denomM = Math.log(10 / 1e-4) - psi_m(zeta);
    const denomH = Math.log(10 / 1e-4) - psi_h(zeta);
    cd = Math.pow(K / denomM, 2); ch = K * K / (denomM * denomH); ce = ch;
    ustar = Math.sqrt(cd) * U;
    cd = Math.max(8e-4, Math.min(2.5e-3, cd)); ch = Math.max(7e-4, Math.min(2.5e-3, ch)); ce = ch;
  }
  const SH = RHO_A * CP_A * ch * U * (sstC - taC);
  const LH = RHO_A * LV * ce * U * Math.max(0, qs - qa);
  const LWin = 0.75 * SIGMA * Math.pow(Ta, 4), LWout = 0.95 * SIGMA * Math.pow(Ts, 4);
  return { SH, LH, LWnet: LWout - LWin, ustar, cd, ch, ce, L };
}
module.exports = { coareBulk };
