const GAME_MODES = Object.freeze({
  casual:        { game_type: 0, game_mode: 0 },
  competitive:   { game_type: 0, game_mode: 1 },
  wingman:       { game_type: 0, game_mode: 2 }, // scrimcomp2v2
  retakes:       { game_type: 0, game_mode: 5 },
  rush:          { game_type: 0, game_mode: 6 },
  armsrace:      { game_type: 1, game_mode: 0 }, // gungameprogressive
  demolition:    { game_type: 1, game_mode: 1 }, // gungametrbomb
  deathmatch:    { game_type: 1, game_mode: 2 },
  custom:        { game_type: 3, game_mode: 0 },
  cooperative:   { game_type: 4, game_mode: 0 },
  coopmission:   { game_type: 4, game_mode: 1 },
  skirmish:      { game_type: 5, game_mode: 0 },
  survival:      { game_type: 6, game_mode: 0 }, // Danger Zone
});

const key = (type, mode) => `${type}:${mode}`;

const GAME_MODE_NAMES = Object.freeze(
  Object.fromEntries(
    Object.entries(GAME_MODES).map(([name, { game_type, game_mode }]) => [key(game_type, game_mode), name])
  )
);

const GAME_MODE_LIST = Object.freeze(Object.keys(GAME_MODES));

function resolveGameMode(name) {
  const normalized = String(name).toLowerCase();
  if (!Object.hasOwn(GAME_MODES, normalized)) {
    throw new Error(`Unknown game mode "${name}". Allowed: ${Object.keys(GAME_MODES).join(', ')}`);
  }
  return GAME_MODES[normalized];
}

function nameOfGameMode(type, mode) {
  return GAME_MODE_NAMES[key(Number(type), Number(mode))] ?? 'unknown';
}

module.exports = {
  GAME_MODE_LIST,
  resolveGameMode,
  nameOfGameMode,
};