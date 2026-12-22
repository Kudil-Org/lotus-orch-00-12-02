// Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.
import {describe,expect,it} from 'vitest';
import {latestTurnScrollTop} from '../../packages/ui/src/lib/chat-scroll';

describe('chat scroll targets the current conversation turn',()=>{
  it('does not scroll to a tall report or desktop below a short reply',()=>{
    expect(latestTurnScrollTop({turnTop:500,responseBottom:680,viewportHeight:400,scrollHeight:2400})).toBe(486);
  });
  it('follows the response end when a long reply exceeds the viewport',()=>{
    expect(latestTurnScrollTop({turnTop:500,responseBottom:1250,viewportHeight:400,scrollHeight:2400})).toBe(864);
  });
  it('clamps the position when the history is shorter than the viewport',()=>{
    expect(latestTurnScrollTop({turnTop:15,responseBottom:200,viewportHeight:400,scrollHeight:300})).toBe(0);
    expect(latestTurnScrollTop({turnTop:790,responseBottom:840,viewportHeight:400,scrollHeight:850})).toBe(450);
  });
});
