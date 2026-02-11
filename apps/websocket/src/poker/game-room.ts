import type { WebSocket } from 'ws';
import type {
  Card,
  GamePhase,
  GameState,
  Player,
  PlayerAction,
  RoundResult,
  HandResult,
} from '@poker/types';
import { Deck } from './deck';
import { evaluateHand, compareHands } from './hand-evaluator';
import { calculateBotAction } from './bot-logic';
import { db, tablePlayers, users, gameHistory, transactions, eq, and } from '@poker/db';

const TURN_TIME_LIMIT = 30000; // 30 seconds
const DISCONNECT_TIMEOUT = 60000; // 60 seconds to reconnect

interface RoomPlayer extends Player {
  userId: string;
  ws?: WebSocket; // Optional for bots
  holeCards: Card[];
  disconnectedAt?: number;
}

export interface RoomConfig {
  id: string;
  name: string;
  smallBlind: number;
  bigBlind: number;
  minBuyIn: number;
  maxBuyIn: number;
  maxPlayers: number;
}

export class GameRoom {
  private players: Map<string, RoomPlayer> = new Map();
  private spectators: Map<string, WebSocket> = new Map();
  private disconnectTimers: Map<string, Timer> = new Map();
  private deck: Deck = new Deck();
  private gameState: GameState | null = null;
  private turnTimer: Timer | null = null;
  private turnTimerInterval: Timer | null = null;
  private playersActedThisRound: Set<string> = new Set();
  private lastAggressorId: string | null = null;
  private lastDealerIndex: number = -1;
  private config: RoomConfig;
  private botCleanupTimer: Timer | null = null;

  constructor(config: RoomConfig) {
    this.config = config;
  }

  get id(): string {
    return this.config.id;
  }

  get playerCount(): number {
    return this.players.size;
  }

  getHumanPlayerCount(): number {
    let count = 0;
    for (const player of this.players.values()) {
      if (!player.isBot) {
        count++;
      }
    }
    return count;
  }

  getBotPlayerCount(): number {
    let count = 0;
    for (const player of this.players.values()) {
      if (player.isBot) {
        count++;
      }
    }
    return count;
  }

  getAvailableSeats(): number[] {
    const takenSeats = new Set(Array.from(this.players.values()).map((p) => p.seatNumber));
    const available: number[] = [];
    for (let i = 0; i < this.config.maxPlayers; i++) {
      if (!takenSeats.has(i)) {
        available.push(i);
      }
    }
    return available;
  }

  addPlayer(userId: string, username: string, seatNumber: number, stack: number, ws?: WebSocket, isBot: boolean = false): boolean {
    // Handle reconnection - update WebSocket for existing player (only for humans)
    if (this.players.has(userId)) {
      const existingPlayer = this.players.get(userId)!;
      if (!existingPlayer.isBot && ws) {
        existingPlayer.ws = ws;
        existingPlayer.disconnectedAt = undefined;
      }

      // Cancel any pending disconnect timer
      const disconnectTimer = this.disconnectTimers.get(userId);
      if (disconnectTimer) {
        clearTimeout(disconnectTimer);
        this.disconnectTimers.delete(userId);
        console.log(`Player ${username} reconnected - disconnect timer cancelled`);
      } else {
        console.log(`Player ${username} reconnected`);
      }

      // Send current game state to reconnected player
      if (this.gameState) {
        this.sendToPlayer(userId, {
          type: 'game_state',
          payload: {
            ...this.getPublicGameState(),
            yourCards: existingPlayer.holeCards,
          },
        });
      }
      return true;
    }

    if (this.players.size >= this.config.maxPlayers) {
      return false;
    }

    // Check if seat is taken
    for (const player of this.players.values()) {
      if (player.seatNumber === seatNumber) {
        return false;
      }
    }

    const player: RoomPlayer = {
      id: userId,
      userId,
      username,
      seatNumber,
      stack,
      status: 'waiting',
      currentBet: 0,
      holeCards: [],
      ws,
      isBot,
    };

    this.players.set(userId, player);
    console.log(`Player ${username} joined. Total players: ${this.players.size}`);

    // Cancel bot cleanup if a human joins
    if (!isBot && this.botCleanupTimer) {
      clearTimeout(this.botCleanupTimer);
      this.botCleanupTimer = null;
      console.log('Human player joined, cancelling bot cleanup');
    }

    this.broadcast({
      type: 'player_joined',
      payload: {
        userId,
        username,
        seatNumber,
        stack,
      },
    });

    // Start game if we have 2+ players and no game is running
    if (this.players.size >= 2 && !this.gameState) {
      console.log('Starting new hand in 2 seconds...');
      setTimeout(() => this.startNewHand(), 2000);
    }

    return true;
  }

  removePlayer(userId: string): number {
    const player = this.players.get(userId);
    if (!player) {
      return 0;
    }

    // Clear any pending disconnect timer
    const disconnectTimer = this.disconnectTimers.get(userId);
    if (disconnectTimer) {
      clearTimeout(disconnectTimer);
      this.disconnectTimers.delete(userId);
    }

    const stack = player.stack;

    // If player was in active game, handle their departure but keep them visible
    if (this.gameState) {
      const gamePlayer = this.gameState.players.find((p) => p.userId === userId);
      if (gamePlayer && gamePlayer.status !== 'folded') {
        gamePlayer.status = 'folded';

        // Remove from active players map (they can't play anymore)
        this.players.delete(userId);

        this.broadcast({
          type: 'player_left',
          payload: { userId },
        });

        // Broadcast updated game state so everyone sees them as folded
        this.broadcast({
          type: 'game_state',
          payload: this.getPublicGameState(),
        });

        // Send updated state with hole cards to remaining players
        for (const p of this.players.values()) {
          this.sendToPlayer(p.userId, {
            type: 'game_state',
            payload: {
              ...this.getPublicGameState(),
              yourCards: p.holeCards,
            },
          });
        }

        this.checkForWinner();
      } else {
        // Player already folded, just remove them
        this.players.delete(userId);
        this.broadcast({
          type: 'player_left',
          payload: { userId },
        });
      }
    } else {
      // No active game, just remove player
      this.players.delete(userId);
      this.broadcast({
        type: 'player_left',
        payload: { userId },
      });
    }

    // Check if only bots remain after removing a human player
    if (!player.isBot) {
      this.checkAndScheduleBotCleanup();
    }

    return stack;
  }

  private checkAndScheduleBotCleanup(): void {
    const humanCount = this.getHumanPlayerCount();
    const botCount = this.getBotPlayerCount();

    // If no humans remain but bots do, schedule cleanup
    if (humanCount === 0 && botCount > 0) {
      // Clear any existing cleanup timer
      if (this.botCleanupTimer) {
        clearTimeout(this.botCleanupTimer);
      }

      console.log(`No human players remaining. Scheduling bot cleanup in 2 seconds (${botCount} bots)`);

      this.botCleanupTimer = setTimeout(() => {
        this.botCleanupTimer = null;
        this.cleanupAllBots();
      }, 2000); // 2 seconds delay
    } else if (humanCount > 0 && this.botCleanupTimer) {
      // Human joined, cancel cleanup
      clearTimeout(this.botCleanupTimer);
      this.botCleanupTimer = null;
      console.log('Human player joined, cancelling bot cleanup');
    }
  }

  private cleanupAllBots(): void {
    console.log('Cleaning up all bots - no human players remaining');

    // End active game if one is running
    if (this.gameState) {
      // End the current hand gracefully
      const activePlayers = this.gameState.players.filter((p) => p.status !== 'folded');
      if (activePlayers.length > 1) {
        // Award pot to the player with the best hand (or split if tied)
        this.showdown();
      } else if (activePlayers.length === 1) {
        // Only one player left, they win
        this.checkForWinner();
      }
      this.gameState = null;
    }

    // Collect all bot user IDs
    const botUserIds: string[] = [];
    for (const [userId, player] of this.players.entries()) {
      if (player.isBot) {
        botUserIds.push(userId);
      }
    }

    // Remove all bots
    for (const botUserId of botUserIds) {
      this.players.delete(botUserId);
      this.broadcast({
        type: 'player_left',
        payload: { userId: botUserId },
      });
    }

    console.log(`Removed ${botUserIds.length} bots from room`);
  }

  handlePlayerDisconnect(userId: string): void {
    const player = this.players.get(userId);
    if (!player) {
      return;
    }

    // Mark player as disconnected
    player.disconnectedAt = Date.now();
    console.log(`Player ${player.username} disconnected - starting ${DISCONNECT_TIMEOUT / 1000}s timeout`);

    // Broadcast disconnect status
    this.broadcast({
      type: 'player_disconnected',
      payload: {
        userId,
        username: player.username,
        reconnectTimeout: DISCONNECT_TIMEOUT,
      },
    });

    // Start disconnect timer - if they don't reconnect, sit them out
    const timer = setTimeout(async () => {
      this.disconnectTimers.delete(userId);

      const currentPlayer = this.players.get(userId);
      if (currentPlayer && currentPlayer.disconnectedAt) {
        console.log(`Player ${currentPlayer.username} failed to reconnect - sitting out`);
        await this.sitOutPlayer(userId, 'disconnect');
      }
    }, DISCONNECT_TIMEOUT);

    this.disconnectTimers.set(userId, timer);
  }

  isPlayerDisconnected(userId: string): boolean {
    const player = this.players.get(userId);
    return player ? !!player.disconnectedAt : false;
  }

  async sitOutPlayer(userId: string, reason: 'timeout' | 'disconnect' = 'timeout'): Promise<void> {
    const player = this.players.get(userId);
    if (!player) {
      return;
    }

    // Skip database operations for bots (they don't exist in the database)
    if (player.isBot) {
      console.log(`Removing bot ${player.username} (${reason})`);
      
      // Mark as folded in game state if game is active
      if (this.gameState) {
        const gamePlayer = this.gameState.players.find((p) => p.userId === userId);
        if (gamePlayer) {
          gamePlayer.status = 'folded';
        }
      }

      // Remove from active players
      this.players.delete(userId);
      
      // Broadcast that bot was removed
      this.broadcast({
        type: 'player_sat_out',
        payload: {
          userId,
          username: player.username,
          reason,
          chipsReturned: 0, // Bots don't have chips to return
        },
      });

      // If game is active, broadcast updated state and continue
      if (this.gameState) {
        this.broadcast({
          type: 'game_state',
          payload: this.getPublicGameState(),
        });

        // Send updated state with hole cards to remaining players
        for (const p of this.players.values()) {
          this.sendToPlayer(p.userId, {
            type: 'game_state',
            payload: {
              ...this.getPublicGameState(),
              yourCards: p.holeCards,
            },
          });
        }

        // Check if we have a winner or need to advance
        if (!this.checkForWinner()) {
          this.advanceGame();
        }
      }
      
      return;
    }

    // Clear any pending disconnect timer
    const disconnectTimer = this.disconnectTimers.get(userId);
    if (disconnectTimer) {
      clearTimeout(disconnectTimer);
      this.disconnectTimers.delete(userId);
    }

    console.log(`Sitting out player ${player.username} (${reason}), returning ${player.stack} chips`);

    const stackToReturn = player.stack;

    // Mark as folded in game state if game is active
    if (this.gameState) {
      const gamePlayer = this.gameState.players.find((p) => p.userId === userId);
      if (gamePlayer) {
        gamePlayer.status = 'folded';
      }
    }

    // Remove from active players
    this.players.delete(userId);

    // Return chips to user balance and remove from table
    try {
      // Get current user balance
      const [user] = await db
        .select({ balance: users.balance })
        .from(users)
        .where(eq(users.id, userId));

      if (user) {
        // Add stack back to user balance
        await db
          .update(users)
          .set({ balance: user.balance + stackToReturn })
          .where(eq(users.id, userId));
      }

      // Remove from table_players
      await db
        .delete(tablePlayers)
        .where(
          and(
            eq(tablePlayers.roomId, this.config.id),
            eq(tablePlayers.userId, userId)
          )
        );
    } catch (error) {
      console.error('Failed to return chips for sat out player:', error);
    }

    // Broadcast that player was sat out
    this.broadcast({
      type: 'player_sat_out',
      payload: {
        userId,
        username: player.username,
        reason,
        chipsReturned: stackToReturn,
      },
    });

    // If game is active, broadcast updated state and continue
    if (this.gameState) {
      this.broadcast({
        type: 'game_state',
        payload: this.getPublicGameState(),
      });

      // Send updated state with hole cards to remaining players
      for (const p of this.players.values()) {
        this.sendToPlayer(p.userId, {
          type: 'game_state',
          payload: {
            ...this.getPublicGameState(),
            yourCards: p.holeCards,
          },
        });
      }

      // Check if we have a winner or need to advance
      if (!this.checkForWinner()) {
        this.advanceGame();
      }
    }
  }

  addSpectator(userId: string, ws: WebSocket): void {
    this.spectators.set(userId, ws);
    // Send current game state
    if (this.gameState) {
      this.sendToPlayer(userId, {
        type: 'game_state',
        payload: this.getPublicGameState(),
      });
    }
  }

  removeSpectator(userId: string): void {
    this.spectators.delete(userId);
  }

  handleAction(userId: string, action: PlayerAction, amount?: number): boolean {
    const player = this.players.get(userId);
    const playerName = player?.username || userId;
    console.log(`[ACTION] ${playerName} attempting: ${action}${amount ? ` (${amount})` : ''}`);

    if (!this.gameState) {
      console.log('[ACTION] No game state!');
      return false;
    }

    const currentPlayer = this.gameState.players[this.gameState.currentPlayerIndex];
    console.log(`[ACTION] Current turn: ${currentPlayer?.username} (${currentPlayer?.userId}), Action from: ${playerName} (${userId})`);
    
    if (currentPlayer.userId !== userId) {
      console.log(`[ACTION] Not this player's turn! Expected: ${currentPlayer.userId}, Got: ${userId}`);
      return false;
    }

    if (!player) {
      console.log(`[ACTION] Player not found in map: ${userId}`);
      return false;
    }

    this.clearTurnTimer();

    let success = false;

    console.log(`[ACTION] Executing ${action} for ${playerName}`);
    switch (action) {
      case 'fold':
        success = this.handleFold(player);
        break;
      case 'check':
        success = this.handleCheck(player);
        break;
      case 'call':
        success = this.handleCall(player);
        break;
      case 'raise':
        success = this.handleRaise(player, amount || 0);
        break;
      case 'all-in':
        success = this.handleAllIn(player);
        break;
    }

    console.log(`[ACTION] ${playerName} ${action} result: ${success ? 'SUCCESS' : 'FAILED'}`);

    if (success) {
      // Track that this player has acted
      this.playersActedThisRound.add(userId);
      console.log(`[ACTION] Players acted this round: ${Array.from(this.playersActedThisRound).join(', ')}`);

      // If it's a raise or all-in that increases the bet, reset acted tracking (others need to respond)
      if (action === 'raise' || (action === 'all-in' && player.currentBet > this.gameState.currentBet)) {
        console.log(`[ACTION] ${action} increased bet, resetting acted tracking`);
        this.playersActedThisRound.clear();
        this.playersActedThisRound.add(userId); // Raiser has acted
        this.lastAggressorId = userId;
      }

      this.broadcast({
        type: 'action_result',
        payload: {
          userId,
          action,
          amount: action === 'raise' ? amount : player.currentBet,
          stack: player.stack,
        },
      });

      console.log(`[ACTION] Advancing game after ${playerName}'s ${action}`);
      this.advanceGame();
    } else {
      console.log(`[ACTION] Action failed for ${playerName}, not advancing game`);
    }

    return success;
  }

  private handleFold(player: RoomPlayer): boolean {
    const gamePlayer = this.gameState!.players.find((p) => p.userId === player.userId);
    if (gamePlayer) {
      gamePlayer.status = 'folded';
    }
    player.status = 'folded';
    return true;
  }

  private handleCheck(player: RoomPlayer): boolean {
    if (player.currentBet < this.gameState!.currentBet) {
      return false; // Can't check if there's a bet to call
    }
    return true;
  }

  private handleCall(player: RoomPlayer): boolean {
    const callAmount = this.gameState!.currentBet - player.currentBet;
    if (callAmount <= 0) {
      return false;
    }

    const actualCall = Math.min(callAmount, player.stack);
    player.stack -= actualCall;
    player.currentBet += actualCall;
    this.gameState!.pot += actualCall;

    if (player.stack === 0) {
      player.status = 'all-in';
      const gamePlayer = this.gameState!.players.find((p) => p.userId === player.userId);
      if (gamePlayer) {
        gamePlayer.status = 'all-in';
        gamePlayer.stack = 0;
      }
    }

    this.syncPlayerState(player);
    return true;
  }

  private handleRaise(player: RoomPlayer, raiseAmount: number): boolean {
    const callAmount = this.gameState!.currentBet - player.currentBet;
    const totalAmount = callAmount + raiseAmount;

    console.log(`[RAISE] ${player.username}: callAmount=${callAmount}, raiseAmount=${raiseAmount}, totalAmount=${totalAmount}, stack=${player.stack}, minRaise=${this.gameState!.minRaise}`);

    if (totalAmount > player.stack) {
      console.log(`[RAISE] FAILED: Total amount ${totalAmount} exceeds stack ${player.stack}`);
      return false;
    }

    if (raiseAmount < this.gameState!.minRaise && player.stack > totalAmount) {
      console.log(`[RAISE] FAILED: Raise amount ${raiseAmount} is less than minRaise ${this.gameState!.minRaise} and not all-in`);
      return false; // Raise must be at least min raise unless all-in
    }

    player.stack -= totalAmount;
    player.currentBet += totalAmount;
    this.gameState!.pot += totalAmount;
    this.gameState!.currentBet = player.currentBet;
    this.gameState!.minRaise = raiseAmount;

    if (player.stack === 0) {
      player.status = 'all-in';
    }

    this.syncPlayerState(player);
    console.log(`[RAISE] SUCCESS: ${player.username} raised to ${player.currentBet}, remaining stack: ${player.stack}`);
    return true;
  }

  private handleAllIn(player: RoomPlayer): boolean {
    const allInAmount = player.stack;
    player.currentBet += allInAmount;
    this.gameState!.pot += allInAmount;

    if (player.currentBet > this.gameState!.currentBet) {
      const raiseAmount = player.currentBet - this.gameState!.currentBet;
      this.gameState!.currentBet = player.currentBet;
      if (raiseAmount > this.gameState!.minRaise) {
        this.gameState!.minRaise = raiseAmount;
      }
    }

    player.stack = 0;
    player.status = 'all-in';

    const gamePlayer = this.gameState!.players.find((p) => p.userId === player.userId);
    if (gamePlayer) {
      gamePlayer.status = 'all-in';
      gamePlayer.stack = 0;
      gamePlayer.currentBet = player.currentBet;
    }

    return true;
  }

  private syncPlayerState(player: RoomPlayer): void {
    const gamePlayer = this.gameState!.players.find((p) => p.userId === player.userId);
    if (gamePlayer) {
      gamePlayer.stack = player.stack;
      gamePlayer.currentBet = player.currentBet;
      gamePlayer.status = player.status;
    }
  }

  private startNewHand(): void {
    console.log('[NEW_HAND] Starting new hand');
    const activePlayers = Array.from(this.players.values()).filter(
      (p) => p.stack > 0
    );
    console.log(`[NEW_HAND] Active players: ${activePlayers.length}`, activePlayers.map(p => ({ username: p.username, stack: p.stack, isBot: p.isBot })));

    if (activePlayers.length < 2) {
      console.log('[NEW_HAND] Not enough players, returning');
      this.gameState = null;
      return;
    }

    this.deck.reset();

    // Reset betting round tracking
    this.playersActedThisRound.clear();
    this.lastAggressorId = null;
    console.log('[NEW_HAND] Reset betting round tracking');

    // Sort by seat number
    activePlayers.sort((a, b) => a.seatNumber - b.seatNumber);

    // Determine dealer, small blind, big blind (rotate from last hand)
    const dealerIndex = (this.lastDealerIndex + 1) % activePlayers.length;
    this.lastDealerIndex = dealerIndex; // Save for next hand

    // In heads-up, dealer is small blind and acts first preflop
    const isHeadsUp = activePlayers.length === 2;
    const smallBlindIndex = isHeadsUp ? dealerIndex : (dealerIndex + 1) % activePlayers.length;
    const bigBlindIndex = isHeadsUp ? (dealerIndex + 1) % activePlayers.length : (dealerIndex + 2) % activePlayers.length;

    console.log(`[NEW_HAND] Dealer: ${activePlayers[dealerIndex].username}, SB: ${activePlayers[smallBlindIndex].username}, BB: ${activePlayers[bigBlindIndex].username}`);

    // Reset player states
    for (const player of activePlayers) {
      player.status = 'active';
      player.currentBet = 0;
      player.holeCards = this.deck.deal(2);
    }

    // Post blinds
    const smallBlindPlayer = activePlayers[smallBlindIndex];
    const bigBlindPlayer = activePlayers[bigBlindIndex];

    const sbAmount = Math.min(this.config.smallBlind, smallBlindPlayer.stack);
    const bbAmount = Math.min(this.config.bigBlind, bigBlindPlayer.stack);

    smallBlindPlayer.stack -= sbAmount;
    smallBlindPlayer.currentBet = sbAmount;
    if (smallBlindPlayer.stack === 0) smallBlindPlayer.status = 'all-in';

    bigBlindPlayer.stack -= bbAmount;
    bigBlindPlayer.currentBet = bbAmount;
    if (bigBlindPlayer.stack === 0) bigBlindPlayer.status = 'all-in';

    const pot = sbAmount + bbAmount;
    console.log(`[NEW_HAND] Blinds posted: SB=${sbAmount}, BB=${bbAmount}, Pot=${pot}`);

    // Create game state
    this.gameState = {
      id: crypto.randomUUID(),
      roomId: this.config.id,
      phase: 'preflop',
      pot,
      communityCards: [],
      currentPlayerIndex: (bigBlindIndex + 1) % activePlayers.length,
      dealerIndex,
      smallBlindIndex,
      bigBlindIndex,
      currentBet: bbAmount,
      minRaise: this.config.bigBlind,
      players: activePlayers.map((p) => ({
        id: p.id,
        userId: p.userId,
        username: p.username,
        seatNumber: p.seatNumber,
        stack: p.stack,
        status: p.status,
        currentBet: p.currentBet,
        isDealer: p.seatNumber === activePlayers[dealerIndex].seatNumber,
        isSmallBlind: p.seatNumber === activePlayers[smallBlindIndex].seatNumber,
        isBigBlind: p.seatNumber === activePlayers[bigBlindIndex].seatNumber,
        isBot: p.isBot,
      })),
      turnStartTime: Date.now(),
      turnTimeLimit: TURN_TIME_LIMIT,
    };

    const firstToAct = this.gameState.players[this.gameState.currentPlayerIndex];
    console.log(`[NEW_HAND] First to act: ${firstToAct.username} (${firstToAct.userId}), isBot: ${firstToAct.isBot}`);

    // Broadcast new hand
    this.broadcast({
      type: 'new_round',
      payload: this.getPublicGameState(),
    });

    // Send hole cards to each player
    for (const player of activePlayers) {
      this.sendToPlayer(player.userId, {
        type: 'game_state',
        payload: {
          ...this.getPublicGameState(),
          yourCards: player.holeCards,
        },
      });
    }

    // Check if first player to act is a bot
    if (firstToAct.isBot) {
      console.log(`[NEW_HAND] First player is bot, triggering bot action`);
      const roomPlayer = this.players.get(firstToAct.userId);
      if (roomPlayer) {
        this.triggerBotAction(firstToAct.userId, this.gameState.currentPlayerIndex);
      }
    } else {
      console.log(`[NEW_HAND] First player is human, starting turn timer`);
      this.startTurnTimer();
    }
  }

  private advanceGame(): void {
    if (!this.gameState) {
      console.log('[ADVANCE] No game state, returning');
      return;
    }

    console.log(`[ADVANCE] Current player index: ${this.gameState.currentPlayerIndex}, Phase: ${this.gameState.phase}`);

    // Check if only one player remains
    if (this.checkForWinner()) {
      console.log('[ADVANCE] Winner found, returning');
      return;
    }

    // Move to next active player
    let nextIndex = this.gameState.currentPlayerIndex;
    let loopCount = 0;

    do {
      nextIndex = (nextIndex + 1) % this.gameState.players.length;
      loopCount++;

      // Prevent infinite loop
      if (loopCount > this.gameState.players.length) {
        console.log('[ADVANCE] Infinite loop detected, breaking');
        break;
      }
    } while (
      this.gameState.players[nextIndex].status === 'folded' ||
      this.gameState.players[nextIndex].status === 'all-in'
    );

    console.log(`[ADVANCE] Next player index: ${nextIndex}, Player: ${this.gameState.players[nextIndex]?.username}, Status: ${this.gameState.players[nextIndex]?.status}`);

    // Check if betting round is complete
    if (this.isBettingRoundComplete()) {
      console.log('[ADVANCE] Betting round complete, advancing phase');
      this.advancePhase();
      return;
    }

    this.gameState.currentPlayerIndex = nextIndex;
    this.gameState.turnStartTime = Date.now();

    const currentPlayer = this.gameState.players[nextIndex];
    const roomPlayer = this.players.get(currentPlayer.userId);

    console.log(`[ADVANCE] Current player: ${currentPlayer.username} (${currentPlayer.userId}), isBot: ${currentPlayer.isBot}`);

    // Check if current player is a bot
    if (currentPlayer.isBot && roomPlayer) {
      console.log(`[ADVANCE] Bot player detected, triggering bot action for ${currentPlayer.username}`);
      // Broadcast game state first so clients know whose turn it is
      this.broadcast({
        type: 'game_state',
        payload: this.getPublicGameState(),
      });

      // Also send hole cards to each player
      for (const player of this.players.values()) {
        this.sendToPlayer(player.userId, {
          type: 'game_state',
          payload: {
            ...this.getPublicGameState(),
            yourCards: player.holeCards,
          },
        });
      }

      // Trigger bot action instead of starting timer
      this.triggerBotAction(currentPlayer.userId, nextIndex);
      return;
    }

    // Broadcast full game state so all clients know whose turn it is
    this.broadcast({
      type: 'game_state',
      payload: this.getPublicGameState(),
    });

    // Also send hole cards to each player
    for (const player of this.players.values()) {
      this.sendToPlayer(player.userId, {
        type: 'game_state',
        payload: {
          ...this.getPublicGameState(),
          yourCards: player.holeCards,
        },
      });
    }

    console.log(`[ADVANCE] Starting turn timer for human player ${currentPlayer.username}`);
    this.startTurnTimer();
  }

  private isBettingRoundComplete(): boolean {
    if (!this.gameState) {
      console.log('[BETTING] No game state');
      return true;
    }

    const activePlayers = this.gameState.players.filter(
      (p) => p.status === 'active'
    );

    console.log(`[BETTING] Active players: ${activePlayers.length}, Players acted: ${this.playersActedThisRound.size}`);
    activePlayers.forEach(p => {
      const acted = this.playersActedThisRound.has(p.userId);
      console.log(`[BETTING]   ${p.username}: bet=${p.currentBet}, currentBet=${this.gameState!.currentBet}, acted=${acted}`);
    });

    if (activePlayers.length <= 1) {
      console.log('[BETTING] Only 1 or fewer active players, round complete');
      return true;
    }

    // All active players must have acted AND matched the current bet
    const allPlayersActed = activePlayers.every(
      (p) => this.playersActedThisRound.has(p.userId)
    );

    const allBetsMatched = activePlayers.every(
      (p) => p.currentBet === this.gameState!.currentBet
    );

    const complete = allPlayersActed && allBetsMatched;
    console.log(`[BETTING] Round complete: ${complete} (allActed: ${allPlayersActed}, allMatched: ${allBetsMatched})`);
    return complete;
  }

  private advancePhase(): void {
    if (!this.gameState) return;

    // Reset tracking for new betting round
    this.playersActedThisRound.clear();
    this.lastAggressorId = null;

    // Reset bets for new phase
    for (const player of this.gameState.players) {
      player.currentBet = 0;
    }
    for (const player of this.players.values()) {
      player.currentBet = 0;
    }
    this.gameState.currentBet = 0;
    this.gameState.minRaise = this.config.bigBlind;

    const phases: GamePhase[] = ['preflop', 'flop', 'turn', 'river', 'showdown'];
    const currentPhaseIndex = phases.indexOf(this.gameState.phase);

    if (currentPhaseIndex >= phases.length - 1) {
      this.showdown();
      return;
    }

    this.gameState.phase = phases[currentPhaseIndex + 1];

    // Deal community cards
    switch (this.gameState.phase) {
      case 'flop':
        this.gameState.communityCards = this.deck.deal(3);
        break;
      case 'turn':
        this.gameState.communityCards.push(...this.deck.deal(1));
        break;
      case 'river':
        this.gameState.communityCards.push(...this.deck.deal(1));
        break;
      case 'showdown':
        this.showdown();
        return;
    }

    // Find first active player after dealer
    let startIndex = (this.gameState.dealerIndex + 1) % this.gameState.players.length;
    while (
      this.gameState.players[startIndex].status === 'folded' ||
      this.gameState.players[startIndex].status === 'all-in'
    ) {
      startIndex = (startIndex + 1) % this.gameState.players.length;
    }

    this.gameState.currentPlayerIndex = startIndex;
    this.gameState.turnStartTime = Date.now();

    const currentPlayer = this.gameState.players[startIndex];
    const roomPlayer = this.players.get(currentPlayer.userId);
    
    console.log(`[ADVANCE_PHASE] New phase: ${this.gameState.phase}, First to act: ${currentPlayer.username} (${currentPlayer.userId}), isBot: ${currentPlayer.isBot}`);

    this.broadcast({
      type: 'game_state',
      payload: this.getPublicGameState(),
    });

    // Send updated state with hole cards to each player
    for (const player of this.players.values()) {
      this.sendToPlayer(player.userId, {
        type: 'game_state',
        payload: {
          ...this.getPublicGameState(),
          yourCards: player.holeCards,
        },
      });
    }

    // Check if all active players are all-in
    const activePlayers = this.gameState.players.filter((p) => p.status === 'active');
    if (activePlayers.length <= 1) {
      // Run out remaining cards
      if (this.gameState.phase === 'flop') {
        this.gameState.communityCards.push(...this.deck.deal(2));
      } else if (this.gameState.phase === 'turn') {
        this.gameState.communityCards.push(...this.deck.deal(1));
      }
      this.showdown();
      return;
    }

    // Check if current player is a bot
    if (currentPlayer.isBot && roomPlayer) {
      console.log(`[ADVANCE_PHASE] Bot player detected, triggering bot action for ${currentPlayer.username}`);
      this.triggerBotAction(currentPlayer.userId, startIndex);
      return;
    }

    console.log(`[ADVANCE_PHASE] Starting turn timer for human player ${currentPlayer.username}`);
    this.startTurnTimer();
  }

  private checkForWinner(): boolean {
    if (!this.gameState) return true;

    const remainingPlayers = this.gameState.players.filter(
      (p) => p.status !== 'folded'
    );

    if (remainingPlayers.length === 1) {
      const winner = remainingPlayers[0];
      const winAmount = this.gameState.pot;

      // Award pot to winner
      const winnerPlayer = this.players.get(winner.userId);
      if (winnerPlayer) {
        winnerPlayer.stack += winAmount;
        winner.stack = winnerPlayer.stack;
      }

      const result: RoundResult = {
        winners: [
          {
            userId: winner.userId,
            username: winner.username,
            amount: winAmount,
          },
        ],
        pot: this.gameState.pot,
      };

      this.broadcast({
        type: 'hand_result',
        payload: result,
      });

      this.saveGameResult(result);
      this.endHand();
      return true;
    }

    return false;
  }

  private showdown(): void {
    if (!this.gameState) return;

    const eligiblePlayers = this.gameState.players.filter(
      (p) => p.status !== 'folded'
    );

    // Evaluate all hands
    const results: Array<{ player: Player; hand: HandResult }> = [];

    for (const player of eligiblePlayers) {
      const roomPlayer = this.players.get(player.userId);
      if (!roomPlayer) continue;

      const hand = evaluateHand(roomPlayer.holeCards, this.gameState.communityCards);
      hand.userId = player.userId;
      results.push({ player, hand });
    }

    // Sort by hand strength
    results.sort((a, b) => compareHands(b.hand, a.hand));

    // Find winners (could be multiple in case of tie)
    const winners: Array<{
      userId: string;
      username: string;
      amount: number;
      hand: HandResult;
    }> = [];

    const topHandValue = results[0].hand.rankValue;
    const winningPlayers = results.filter((r) => r.hand.rankValue === topHandValue);
    const winAmount = Math.floor(this.gameState.pot / winningPlayers.length);

    for (const { player, hand } of winningPlayers) {
      const roomPlayer = this.players.get(player.userId);
      if (roomPlayer) {
        roomPlayer.stack += winAmount;
      }

      winners.push({
        userId: player.userId,
        username: player.username,
        amount: winAmount,
        hand,
      });
    }

    // Reveal all hands
    const revealedHands: Record<string, Card[]> = {};
    for (const { player } of results) {
      const roomPlayer = this.players.get(player.userId);
      if (roomPlayer) {
        revealedHands[player.userId] = roomPlayer.holeCards;
      }
    }

    const result: RoundResult = {
      winners,
      pot: this.gameState.pot,
    };

    this.broadcast({
      type: 'hand_result',
      payload: {
        ...result,
        revealedHands,
        communityCards: this.gameState.communityCards,
      },
    });

    this.saveGameResult(result);
    this.endHand();
  }

  private async saveGameResult(result: RoundResult): Promise<void> {
    try {
      // Update player stacks in database (skip bots - they don't exist in DB)
      for (const player of this.players.values()) {
        if (player.isBot) continue; // Skip bots
        
        await db
          .update(tablePlayers)
          .set({ stack: player.stack })
          .where(
            and(eq(tablePlayers.roomId, this.config.id), eq(tablePlayers.userId, player.userId))
          );
      }

      // Save game history (only if winner is human)
      if (result.winners.length > 0 && this.gameState) {
        const firstWinner = result.winners[0];
        const winnerPlayer = this.players.get(firstWinner.userId);
        
        // Only save to database if winner is human (bots don't exist in DB)
        if (winnerPlayer && !winnerPlayer.isBot) {
          await db.insert(gameHistory).values({
            roomId: this.config.id,
            winnerId: firstWinner.userId,
            pot: result.pot,
            communityCards: JSON.stringify(this.gameState.communityCards),
            handData: JSON.stringify(result),
          });

          // Record winning transactions (only for humans)
          for (const winner of result.winners) {
            const winnerPlayer = this.players.get(winner.userId);
            if (winnerPlayer && !winnerPlayer.isBot) {
              await db.insert(transactions).values({
                userId: winner.userId,
                roomId: this.config.id,
                type: 'win',
                amount: winner.amount,
                balanceBefore: 0, // Stack based, not wallet
                balanceAfter: 0,
              });
            }
          }
        }
      }
    } catch (error) {
      console.error('Failed to save game result:', error);
    }
  }

  private endHand(): void {
    this.clearTurnTimer();

    // Remove players with no chips
    const brokePlayers: string[] = [];
    for (const player of this.players.values()) {
      if (player.stack <= 0) {
        brokePlayers.push(player.userId);
      }
    }

    for (const userId of brokePlayers) {
      this.players.delete(userId);
      this.broadcast({
        type: 'player_left',
        payload: { userId, reason: 'busted' },
      });
    }

    this.gameState = null;

    // Start new hand after delay if enough players
    if (this.players.size >= 2) {
      setTimeout(() => this.startNewHand(), 5000);
    }
  }

  private startTurnTimer(): void {
    this.clearTurnTimer();

    this.turnTimer = setTimeout(async () => {
      if (!this.gameState) return;

      const currentPlayer = this.gameState.players[this.gameState.currentPlayerIndex];
      const roomPlayer = this.players.get(currentPlayer.userId);

      if (roomPlayer) {
        // Skip timeout for bots (they should never timeout)
        if (roomPlayer.isBot) {
          return;
        }

        // Player timed out - sit them out of the table entirely
        console.log(`Player ${roomPlayer.username} timed out - sitting them out`);

        this.broadcast({
          type: 'timer_update',
          payload: {
            userId: currentPlayer.userId,
            timedOut: true,
          },
        });

        // Sit out the player (removes from table, returns chips to balance)
        await this.sitOutPlayer(currentPlayer.userId, 'timeout');
      }
    }, TURN_TIME_LIMIT);

    // Broadcast timer updates
    let remaining = TURN_TIME_LIMIT;
    this.turnTimerInterval = setInterval(() => {
      remaining -= 1000;
      if (remaining <= 0 || !this.gameState) {
        if (this.turnTimerInterval) {
          clearInterval(this.turnTimerInterval);
          this.turnTimerInterval = null;
        }
        return;
      }

      this.broadcast({
        type: 'timer_update',
        payload: {
          userId: this.gameState.players[this.gameState.currentPlayerIndex].userId,
          remaining,
        },
      });
    }, 1000);
  }

  private clearTurnTimer(): void {
    if (this.turnTimer) {
      clearTimeout(this.turnTimer);
      this.turnTimer = null;
    }
    if (this.turnTimerInterval) {
      clearInterval(this.turnTimerInterval);
      this.turnTimerInterval = null;
    }
  }

  private triggerBotAction(botUserId: string, playerIndex: number): void {
    if (!this.gameState) {
      console.log(`[BOT] No game state for bot ${botUserId}`);
      return;
    }

    const roomPlayer = this.players.get(botUserId);
    if (!roomPlayer || !roomPlayer.isBot) {
      console.log(`[BOT] Invalid bot player: ${botUserId}`);
      return;
    }

    // Calculate random delay between 1.5s and 3.5s to mimic human thought time
    const delay = 1500 + Math.random() * 2000; // 1500ms to 3500ms
    console.log(`[BOT] ${roomPlayer.username} will act in ${Math.round(delay)}ms`);

    setTimeout(() => {
      // Double-check game state is still valid
      if (!this.gameState) {
        console.log(`[BOT] Game state cleared before bot ${roomPlayer.username} could act`);
        return;
      }
      
      const currentPlayer = this.gameState.players[this.gameState.currentPlayerIndex];
      if (currentPlayer.userId !== botUserId) {
        console.log(`[BOT] ${roomPlayer.username}'s turn passed (current: ${currentPlayer.username})`);
        return; // Bot's turn may have passed
      }

      console.log(`[BOT] ${roomPlayer.username} calculating action...`);
      console.log(`[BOT] Game state: phase=${this.gameState.phase}, currentBet=${this.gameState.currentBet}, pot=${this.gameState.pot}`);
      console.log(`[BOT] Bot stack: ${roomPlayer.stack}, currentBet: ${currentPlayer.currentBet}`);

      const botDecision = calculateBotAction(
        this.gameState,
        roomPlayer.holeCards,
        playerIndex
      );

      console.log(`[BOT] ${roomPlayer.username} decided: ${botDecision.action}${botDecision.amount ? ` (amount: ${botDecision.amount})` : ''}`);

      // Execute the bot's action
      const success = this.handleAction(botUserId, botDecision.action, botDecision.amount);
      console.log(`[BOT] ${roomPlayer.username} action result: ${success ? 'SUCCESS' : 'FAILED'}`);
      
      // If action failed, try a fallback action to prevent game from getting stuck
      if (!success) {
        console.log(`[BOT] ${roomPlayer.username} action failed, trying fallback...`);
        const currentPlayer = this.gameState?.players[this.gameState.currentPlayerIndex];
        if (currentPlayer && currentPlayer.userId === botUserId) {
          const toCall = (this.gameState.currentBet - currentPlayer.currentBet);
          const canCall = toCall > 0 && toCall <= roomPlayer.stack;
          
          if (canCall) {
            console.log(`[BOT] ${roomPlayer.username} falling back to call`);
            this.handleAction(botUserId, 'call');
          } else if (toCall === 0) {
            console.log(`[BOT] ${roomPlayer.username} falling back to check`);
            this.handleAction(botUserId, 'check');
          } else {
            console.log(`[BOT] ${roomPlayer.username} falling back to fold`);
            this.handleAction(botUserId, 'fold');
          }
        }
      }
    }, delay);
  }

  private getPublicGameState(): Partial<GameState> {
    if (!this.gameState) return {};

    return {
      id: this.gameState.id,
      roomId: this.gameState.roomId,
      phase: this.gameState.phase,
      pot: this.gameState.pot,
      communityCards: this.gameState.communityCards,
      currentPlayerIndex: this.gameState.currentPlayerIndex,
      dealerIndex: this.gameState.dealerIndex,
      smallBlindIndex: this.gameState.smallBlindIndex,
      bigBlindIndex: this.gameState.bigBlindIndex,
      currentBet: this.gameState.currentBet,
      minRaise: this.gameState.minRaise,
      players: this.gameState.players.map((p) => ({
        ...p,
        cards: undefined, // Hide other players' cards
      })),
      turnStartTime: this.gameState.turnStartTime,
      turnTimeLimit: this.gameState.turnTimeLimit,
    };
  }

  private broadcast(message: { type: string; payload: unknown }): void {
    const data = JSON.stringify(message);

    for (const player of this.players.values()) {
      // Only send to human players with WebSocket connections
      if (!player.isBot && player.ws && player.ws.readyState === 1) {
        // WebSocket.OPEN
        player.ws.send(data);
      }
    }

    for (const ws of this.spectators.values()) {
      if (ws.readyState === 1) {
        ws.send(data);
      }
    }
  }

  private sendToPlayer(userId: string, message: { type: string; payload: unknown }): void {
    const player = this.players.get(userId);
    // Only send to human players with WebSocket connections
    if (player && !player.isBot && player.ws && player.ws.readyState === 1) {
      player.ws.send(JSON.stringify(message));
    }

    const spectator = this.spectators.get(userId);
    if (spectator && spectator.readyState === 1) {
      spectator.send(JSON.stringify(message));
    }
  }
}
