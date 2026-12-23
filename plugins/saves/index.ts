// SPDX-License-Identifier: MIT
// UI-only plugin mounting over core /api/saves/* endpoints.

export const pageMeta = {
  title: '记忆与存档',
  sub: '.tars-save 存档槽 · 检索 · 检疫与 S/L 回滚',
  icon: 'database',
  stage: 'now',
  featureIds: [],
};

export default {
  register() {
    // Routes are mounted by core server/routes/saves-api.ts.
  },
};
