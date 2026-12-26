/*
 * SPDX-FileCopyrightText: 2026 Euro-Office contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

export function errorText(error) {
  if (error.message === 'UNAUTHORIZED') return 'Your session has expired. Reload the page to log in again.';
  if (error.message === 'SERVER_UNAVAILABLE') return 'The server is unavailable.';
  return error.message;
}
