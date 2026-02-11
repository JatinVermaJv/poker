import type { Card, GameState, PlayerAction } from '@poker/types';
import { evaluateHand } from './hand-evaluator';

const RANDOMNESS_FACTOR = 0.12; // 12% chance to deviate from optimal play

// Rank values for pre-flop evaluation
const RANK_VALUES: Record<string, number> = {
  '2': 2,
  '3': 3,
  '4': 4,
  '5': 5,
  '6': 6,
  '7': 7,
  '8': 8,
  '9': 9,
  '10': 10,
  J: 11,
  Q: 12,
  K: 13,
  A: 14,
};

function getRankValue(rank: string): number {
  return RANK_VALUES[rank] || 0;
}

function isPair(cards: Card[]): boolean {
  return cards.length === 2 && cards[0].rank === cards[1].rank;
}

function isHighCard(card: Card): boolean {
  const rank = getRankValue(card.rank);
  return rank >= 10; // 10, J, Q, K, A
}

function isSuited(cards: Card[]): boolean {
  return cards.length === 2 && cards[0].suit === cards[1].suit;
}

function random(): number {
  return Math.random();
}

function shouldDeviate(): boolean {
  return random() < RANDOMNESS_FACTOR;
}

/**
 * Helper function to round amounts to integers (poker bets must be whole numbers)
 */
function roundAmount(amount: number): number {
  return Math.round(amount);
}

/**
 * Ensures raise amount meets minimum raise requirement
 */
function ensureMinRaise(raiseAmount: number, minRaise: number, stack: number, toCall: number): number {
  const totalNeeded = toCall + raiseAmount;
  
  // If we can't afford minRaise, return the max we can raise (or go all-in)
  if (toCall + minRaise > stack) {
    // Can't meet min raise, return what we can afford (will trigger all-in or call)
    return Math.max(0, stack - toCall);
  }
  
  // Ensure raise is at least minRaise
  return Math.max(raiseAmount, minRaise);
}

/**
 * Calculates the bot's action based on game state and hole cards
 * @param gameState Current game state
 * @param holeCards Bot's hole cards
 * @param playerIndex Index of the bot player in gameState.players
 * @returns The action the bot should take
 */
export function calculateBotAction(
  gameState: GameState,
  holeCards: Card[],
  playerIndex: number
): { action: PlayerAction; amount?: number } {
  const player = gameState.players[playerIndex];
  const currentBet = gameState.currentBet;
  const playerBet = player.currentBet;
  const toCall = currentBet - playerBet;
  const stack = player.stack;
  const canCheck = toCall === 0;
  const phase = gameState.phase;
  const minRaise = gameState.minRaise;

  // Pre-flop logic
  if (phase === 'preflop' || phase === 'waiting') {
    const result = calculatePreFlopAction(holeCards, toCall, stack, canCheck);
    if (result.action === 'raise' && result.amount !== undefined) {
      result.amount = roundAmount(result.amount);
      result.amount = ensureMinRaise(result.amount, minRaise, stack, toCall);
      // If we can't afford the raise, fall back to call or fold
      if (toCall + result.amount > stack) {
        if (toCall <= stack) {
          return { action: 'call' };
        } else {
          return { action: 'fold' };
        }
      }
    }
    return result;
  }

  // Post-flop logic (flop, turn, river)
  const result = calculatePostFlopAction(gameState, holeCards, playerIndex, toCall, stack, canCheck);
  if (result.action === 'raise' && result.amount !== undefined) {
    result.amount = roundAmount(result.amount);
    result.amount = ensureMinRaise(result.amount, minRaise, stack, toCall);
    // If we can't afford the raise, fall back to call or fold
    if (toCall + result.amount > stack) {
      if (toCall <= stack) {
        return { action: 'call' };
      } else {
        return { action: 'fold' };
      }
    }
  }
  return result;
}

function calculatePreFlopAction(
  holeCards: Card[],
  toCall: number,
  stack: number,
  canCheck: boolean
): { action: PlayerAction; amount?: number } {
  const card1 = holeCards[0];
  const card2 = holeCards[1];
  const rank1 = getRankValue(card1.rank);
  const rank2 = getRankValue(card2.rank);
  const isPairHand = isPair(holeCards);
  const isSuitedHand = isSuited(holeCards);
  const highCard = Math.max(rank1, rank2);
  const lowCard = Math.min(rank1, rank2);

  // Strong hands: pairs, high cards (A, K, Q, J)
  if (isPairHand) {
    const pairRank = rank1;
    // High pairs (10+)
    if (pairRank >= 10) {
      if (shouldDeviate()) {
        // Occasionally just call with high pairs
        if (toCall === 0) return { action: 'check' };
        if (toCall > stack * 0.3) return { action: 'call' };
        return { action: 'raise', amount: Math.min(toCall * 2, stack * 0.4) };
      }
      // Usually raise with high pairs
      if (toCall === 0) return { action: 'raise', amount: Math.min(stack * 0.3, 100) };
      if (toCall > stack * 0.5) return { action: 'all-in' };
      return { action: 'raise', amount: Math.min(toCall * 2.5, stack * 0.4) };
    }
    // Medium pairs (7-9)
    if (pairRank >= 7) {
      if (shouldDeviate() && toCall > stack * 0.2) {
        return { action: 'fold' };
      }
      if (toCall === 0) return { action: 'raise', amount: Math.min(stack * 0.2, 50) };
      if (toCall > stack * 0.3) return { action: 'fold' };
      return { action: 'call' };
    }
    // Low pairs
    if (toCall === 0) {
      return shouldDeviate() ? { action: 'check' } : { action: 'raise', amount: Math.min(stack * 0.15, 30) };
    }
    if (toCall > stack * 0.15) return { action: 'fold' };
    return { action: 'call' };
  }

  // High cards (A, K, Q, J)
  if (highCard >= 11) {
    if (isSuitedHand && highCard === 14) {
      // Ace with high kicker suited
      if (toCall === 0) return { action: 'raise', amount: Math.min(stack * 0.25, 80) };
      if (toCall > stack * 0.4) return shouldDeviate() ? { action: 'call' } : { action: 'fold' };
      return { action: 'call' };
    }
    if (highCard === 14 && lowCard >= 10) {
      // Ace with high kicker
      if (toCall === 0) return { action: 'raise', amount: Math.min(stack * 0.2, 60) };
      if (toCall > stack * 0.35) return shouldDeviate() ? { action: 'call' } : { action: 'fold' };
      return { action: 'call' };
    }
    // Other high card combinations
    if (toCall === 0) {
      return shouldDeviate() ? { action: 'check' } : { action: 'raise', amount: Math.min(stack * 0.15, 40) };
    }
    if (toCall > stack * 0.25) return { action: 'fold' };
    return { action: 'call' };
  }

  // Medium cards (8-10)
  if (highCard >= 8) {
    if (toCall === 0) {
      return shouldDeviate() ? { action: 'check' } : { action: 'fold' };
    }
    if (toCall > stack * 0.1) return { action: 'fold' };
    return shouldDeviate() ? { action: 'call' } : { action: 'fold' };
  }

  // Weak hands - fold unless it's free
  if (canCheck) {
    return shouldDeviate() ? { action: 'check' } : { action: 'fold' };
  }
  return { action: 'fold' };
}

function calculatePostFlopAction(
  gameState: GameState,
  holeCards: Card[],
  playerIndex: number,
  toCall: number,
  stack: number,
  canCheck: boolean
): { action: PlayerAction; amount?: number } {
  // Evaluate hand strength (only if we have enough cards)
  let handStrength = 0.3; // Default to weak if we can't evaluate
  if (holeCards.length + gameState.communityCards.length >= 5) {
    try {
      const handResult = evaluateHand(holeCards, gameState.communityCards);
      handStrength = calculateHandStrength(handResult.rankValue, gameState.phase);
    } catch (error) {
      // If evaluation fails, use default strength
      console.warn('Failed to evaluate hand for bot:', error);
    }
  }

  // Count active players to estimate competition
  const activePlayers = gameState.players.filter((p) => p.status === 'active').length;
  const potOdds = toCall / (gameState.pot + toCall);

  // Strong hand (two pair or better)
  if (handStrength >= 0.7) {
    if (shouldDeviate() && handStrength < 0.85) {
      // Occasionally slow-play strong but not nut hands
      if (canCheck) return { action: 'check' };
      if (toCall > stack * 0.3) return { action: 'call' };
      return { action: 'call' };
    }
    // Usually bet/raise with strong hands
    if (canCheck) {
      return { action: 'raise', amount: Math.min(stack * 0.3, gameState.pot * 0.6) };
    }
    if (toCall > stack * 0.5) return { action: 'all-in' };
    if (toCall > stack * 0.3) return { action: 'raise', amount: Math.min(toCall * 2, stack * 0.4) };
    return { action: 'raise', amount: Math.min(toCall * 2.5, stack * 0.35) };
  }

  // Medium hand (pair or better, but not strong)
  if (handStrength >= 0.4) {
    if (shouldDeviate()) {
      // Occasionally bluff or fold
      if (random() < 0.3 && canCheck) {
        return { action: 'raise', amount: Math.min(stack * 0.2, gameState.pot * 0.4) };
      }
      if (toCall > stack * 0.25) {
        return { action: 'fold' };
      }
    }
    // Usually call or check
    if (canCheck) return { action: 'check' };
    if (toCall > stack * 0.2) return { action: 'fold' };
    if (potOdds < 0.3) return { action: 'call' };
    return { action: 'fold' };
  }

  // Weak hand
  if (shouldDeviate() && random() < 0.15) {
    // Occasional bluff
    if (canCheck) {
      return { action: 'raise', amount: Math.min(stack * 0.15, gameState.pot * 0.3) };
    }
    if (toCall < stack * 0.1) {
      return { action: 'raise', amount: Math.min(toCall * 2, stack * 0.15) };
    }
  }
  // Usually fold weak hands
  if (canCheck) return { action: 'check' };
  if (toCall > stack * 0.1) return { action: 'fold' };
  if (potOdds < 0.2) return { action: 'call' };
  return { action: 'fold' };
}

/**
 * Calculates hand strength as a value between 0 and 1
 * Higher values indicate stronger hands
 */
function calculateHandStrength(rankValue: number, phase: GamePhase): number {
  // Normalize rankValue to 0-1 scale
  // Rank values can be very large, so we use a logarithmic scale
  const maxValue = 10000000000; // Approximate max for royal flush
  const normalized = Math.log10(rankValue + 1) / Math.log10(maxValue + 1);

  // Adjust based on phase (earlier phases are less certain)
  const phaseMultiplier = phase === 'flop' ? 0.9 : phase === 'turn' ? 0.95 : 1.0;

  return Math.min(1.0, normalized * phaseMultiplier);
}
