'use strict';

/* The storefront sells one license per game. Keys are minted inside a game
   namespace, recorded on the license, and checked again by the loader surface,
   so a CS2 key can never activate a Rust build (or the other way around). */

const GAMES = ['cs2', 'rust'];

const GAME_LABELS = {
  cs2: 'Counter-Strike 2',
  rust: 'Rust',
};

const GAME_PREFIXES = {
  cs2: 'KET',
  rust: 'RUST',
};

function isGame(value) {
  return GAMES.includes(String(value || '').trim().toLowerCase());
}

function normalizeGame(value, fallback = 'cs2') {
  const game = String(value || '').trim().toLowerCase();
  return GAMES.includes(game) ? game : fallback;
}

function gameLabel(value) {
  return GAME_LABELS[normalizeGame(value)] || 'this game';
}

function keyPrefix(game) {
  return GAME_PREFIXES[normalizeGame(game)] || GAME_PREFIXES.cs2;
}

module.exports = {
  GAMES,
  GAME_LABELS,
  GAME_PREFIXES,
  isGame,
  normalizeGame,
  gameLabel,
  keyPrefix,
};
