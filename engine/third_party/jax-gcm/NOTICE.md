# jax-gcm (Apache-2.0) reference notice

Files `references/jax_gcm_betts_miller.py`, `jax_gcm_betts_miller_terms.py`, `jax_gcm_bm_params.py`, `jax_gcm_convection_docs.md` were downloaded from climate-analytics-lab/jax-gcm for algorithm reference only. License: Apache-2.0 (see `LICENSE`).

`engine/betts_miller.js` is a JavaScript reimplementation of a simplified 3-layer Betts-Miller column closure guided by the jax-gcm file structure/formulas (CAPE/parcel ascent, reference profiles, tau relaxation, deep energy-consistency condition). It is a standalone module and is NOT wired into the default monthly precipitation yet. No JAX/Python source is bundled in the runtime.
