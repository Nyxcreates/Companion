/**
 * Companion Desktop — Modular Character Registry & Expression Mapper
 *
 * Manages selectable SVG character assets (female.svg default, Male.svg alternative),
 * sanitizes them before rendering, and documents whether internal rigging is present.
 */

const fs = require("fs");
const path = require("path");
const { sanitizeSvg } = require("./characterSanitizer");

const CHARACTER_DEFS = Object.freeze([
  {
    id: "female",
    label: "Nikki (Female)",
    file: "female.svg",
    riggingNotes: "Embedded raster PNGs inside SVG clipPaths; supports whole-body breathing, movement, tilt, bounce, and aura expressions (no separate limb/face layers).",
  },
  {
    id: "male",
    label: "Companion (Male)",
    file: "Male.svg",
    riggingNotes: "Flat vector paths without semantic body/face IDs; supports whole-body breathing, movement, tilt, bounce, and aura expressions (needs named head/eyes/arm/leg groups for skeletal rigging).",
  },
]);

const DEFAULT_CHARACTER_ID = "female";

class CharacterRegistry {
  /**
   * @param {object} [options]
   * @param {string} [options.assetsDir]
   * @param {object} [options.store]
   */
  constructor(options = {}) {
    this.assetsDir = options.assetsDir || path.join(__dirname, "assets", "characters");
    this.store = options.store || null;
    this._cache = new Map();

    const saved = this.store ? this.store.get("characterId", DEFAULT_CHARACTER_ID) : DEFAULT_CHARACTER_ID;
    this.selectedId = CHARACTER_DEFS.some((c) => c.id === saved) ? saved : DEFAULT_CHARACTER_ID;
  }

  listCharacters() {
    return CHARACTER_DEFS.map((c) => ({
      id: c.id,
      label: c.label,
      selected: c.id === this.selectedId,
      riggingNotes: c.riggingNotes,
    }));
  }

  getSelectedId() {
    return this.selectedId;
  }

  selectCharacter(id) {
    const def = CHARACTER_DEFS.find((c) => c.id === id);
    if (!def) return null;
    this.selectedId = def.id;
    try {
      if (this.store) this.store.set("characterId", def.id);
    } catch {}
    return this.loadCharacter(def.id);
  }

  loadCharacter(id = this.selectedId) {
    const def = CHARACTER_DEFS.find((c) => c.id === id) || CHARACTER_DEFS[0];
    if (this._cache.has(def.id)) {
      return this._cache.get(def.id);
    }
    const filePath = path.join(this.assetsDir, def.file);
    const raw = fs.readFileSync(filePath, "utf8");
    const svg = sanitizeSvg(raw);
    const asset = {
      id: def.id,
      label: def.label,
      svg,
      riggingSupported: false,
      riggingNotes: def.riggingNotes,
    };
    this._cache.set(def.id, asset);
    return asset;
  }
}

module.exports = {
  CharacterRegistry,
  CHARACTER_DEFS,
  DEFAULT_CHARACTER_ID,
};
