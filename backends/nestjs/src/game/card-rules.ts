export interface CardRuleEffect {
  id: string;
  target: string;
  value: number;
  data: string;
}

export interface CardRulesData {
  evolutionOf: string;
  effects: CardRuleEffect[];
  tapAbilities: CardRuleEffect[];
  crewCivilization: string | null;
}

export function parseCardRulesData(value: unknown, index: number): CardRulesData {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`Card catalog entry ${index} must be an object.`);
  }
  const row = value as Record<string, unknown>;
  return {
    evolutionOf: optionalString(row.evolutionOf, 'evolutionOf', index) ?? '',
    effects: parseEffects(row.effects, 'effects', index),
    tapAbilities: parseEffects(row.tapAbilities, 'tapAbilities', index),
    crewCivilization: optionalString(row.crewCivilization, 'crewCivilization', index) ?? null,
  };
}

function parseEffects(value: unknown, field: string, index: number): CardRuleEffect[] {
  if (value === undefined || value === null) {
    return [];
  }
  if (!Array.isArray(value)) {
    throw new Error(`Card catalog entry ${index} has invalid ${field}.`);
  }
  return value.map((item) => {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      throw new Error(`Card catalog entry ${index} has an invalid ${field} item.`);
    }
    const effect = item as Record<string, unknown>;
    if (
      typeof effect.id !== 'string'
      || (effect.target !== undefined && typeof effect.target !== 'string')
      || (effect.value !== undefined && (!Number.isInteger(effect.value)))
      || (effect.data !== undefined && typeof effect.data !== 'string')
    ) {
      throw new Error(`Card catalog entry ${index} has an invalid ${field} item.`);
    }
    return {
      id: effect.id,
      target: typeof effect.target === 'string' ? effect.target : 'None',
      value: typeof effect.value === 'number' ? effect.value : 0,
      data: typeof effect.data === 'string' ? effect.data : '',
    };
  });
}

function optionalString(value: unknown, field: string, index: number): string | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== 'string') {
    throw new Error(`Card catalog entry ${index} has invalid ${field}.`);
  }
  return value;
}
