const http = require('http');
const WebSocket = require('ws');

// --- GAME CONFIGURATION ---
let gameState = {
    players: {}, 
    bases: [], 
    troopMovements: [], 
    stationedTroops: [], // Tracks stationed armies: { id, ownerId, sector, tankCount }
    cost: {
        tank: { steel: 50, oil: 30 },
        turret: { steel: 80, oil: 10 },
        base: { steel: 150, oil: 100 }
    }
};

// --- HTTP SERVER ---
const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(htmlContent);
});

const wss = new WebSocket.Server({ server });

// --- HELPER: Resource Ticks ---
function updateResources(player) {
    const now = Date.now();
    const elapsedSeconds = (now - player.lastUpdateTime) / 1000;
    const baseCount = gameState.bases.filter(b => b.ownerId === player.id).length;
    const multiplier = 1 + (0.5 * baseCount);
    
    player.steel += elapsedSeconds * (player.steelRate * multiplier);
    player.oil += elapsedSeconds * (player.oilRate * multiplier);
    player.lastUpdateTime = now;
}

// --- ENGINE: Real-Time Tick & Logistics Matrix ---
setInterval(() => {
    const now = Date.now();
    
    Object.values(gameState.players).forEach(player => updateResources(player));

    // 1. Process Active Movements & Check Mid-Transit Interceptions
    for (let i = gameState.troopMovements.length - 1; i >= 0; i--) {
        let troop = gameState.troopMovements[i];
        
        if (now >= troop.arrivalTime) {
            executeArrivalLogic(troop);
            gameState.troopMovements.splice(i, 1);
        } else {
            const totalDuration = troop.arrivalTime - troop.startTime;
            const elapsed = now - troop.startTime;
            troop.progress = Math.min(100, Math.floor((elapsed / totalDuration) * 100));
            
            const steps = troop.targetSector - troop.originSector;
            const currentStep = (elapsed / totalDuration) * steps;
            troop.currentSector = Math.round(troop.originSector + currentStep);
        }
    }

    // 2. Handle Mid-Transit Fleet Clashes & Sector Staging Battles
    executeGlobalSkirmishCheck();
    executeSectorStationedBattles();

    // Broadcast state to all connected terminals
    const payload = JSON.stringify({ type: 'update', state: gameState });
    wss.clients.forEach(client => {
        if (client.readyState === WebSocket.OPEN) client.send(payload);
    });
}, 100);

// --- SKIRMISH ENGINE: Mid-Transit Interceptions ---
function executeGlobalSkirmishCheck() {
    for (let i = 0; i < gameState.troopMovements.length; i++) {
        for (let j = i + 1; j < gameState.troopMovements.length; j++) {
            let t1 = gameState.troopMovements[i];
            let t2 = gameState.troopMovements[j];

            if (t1.ownerId !== t2.ownerId && t1.currentSector === t2.currentSector && t1.tankCount > 0 && t2.tankCount > 0) {
                let clashCount = Math.min(t1.tankCount, t2.tankCount);
                t1.tankCount -= clashCount;
                t2.tankCount -= clashCount;

                let p1 = gameState.players[t1.ownerId];
                let p2 = gameState.players[t2.ownerId];
                if (p1) p1.combatLog = "💥 INTERCEPTION! Fleet clashed with " + t2.ownerId + " in transit at Sector " + t1.currentSector + "! Losses: " + clashCount + " tanks.";
                if (p2) p2.combatLog = "💥 INTERCEPTION! Fleet clashed with " + t1.ownerId + " in transit at Sector " + t2.currentSector + "! Losses: " + clashCount + " tanks.";
            }
        }
    }
    gameState.troopMovements = gameState.troopMovements.filter(t => t.tankCount > 0);
}

// --- SKIRMISH ENGINE: Static Sector Battles ---
function executeSectorStationedBattles() {
    for (let s = 1; s <= 10; s++) {
        let troopsInSector = gameState.stationedTroops.filter(t => t.sector === s && t.tankCount > 0);
        if (troopsInSector.length < 2) continue;

        // Check if there are different owners present in the same location
        let firstOwner = troopsInSector[0].ownerId;
        let runningConflict = troopsInSector.some(t => t.ownerId !== firstOwner);

        if (runningConflict) {
            // Pick two opposing stationed armies to fight a round
            let army1 = troopsInSector[0];
            let army2 = troopsInSector.find(t => t.ownerId !== firstOwner);

            let casualties = Math.min(army1.tankCount, army2.tankCount);
            army1.tankCount -= casualties;
            army2.tankCount -= casualties;

            let p1 = gameState.players[army1.ownerId];
            let p2 = gameState.players[army2.ownerId];
            if (p1) p1.combatLog = "⚔️ SECTOR WARFARE! Your forces are fighting " + army2.ownerId + " inside Sector " + s + "!";
            if (p2) p2.combatLog = "⚔️ SECTOR WARFARE! Your forces are fighting " + army1.ownerId + " inside Sector " + s + "!";
        }
    }
    // Clean out destroyed armies
    gameState.stationedTroops = gameState.stationedTroops.filter(t => t.tankCount > 0);
}

// --- ARRIVAL MECHANICS ---
function executeArrivalLogic(troop) {
    const player = gameState.players[troop.ownerId];
    if (!player || troop.tankCount <= 0) return;

    // Check if there's an enemy base in the sector
    const targetBaseIndex = gameState.bases.findIndex(b => b.sector === troop.targetSector && b.ownerId !== troop.ownerId);

    if (targetBaseIndex !== -1) {
        const targetBase = gameState.bases[targetBaseIndex];
        const targetPlayer = gameState.players[targetBase.ownerId];

        if (targetPlayer) {
            updateResources(targetPlayer);
            let attackingForce = troop.tankCount;
            const defenses = targetPlayer.turrets * 2;
            const lossesToTurrets = Math.min(attackingForce, defenses);
            attackingForce -= lossesToTurrets;

            if (attackingForce > 0) {
                // Outpost raid sequence: Attacking forces fight the base
                const stolenSteel = Math.floor(targetPlayer.steel * 0.40);
                const stolenOil = Math.floor(targetPlayer.oil * 0.40);

                player.steel += stolenSteel;
                player.oil += stolenOil;
                targetPlayer.steel -= stolenSteel;
                targetPlayer.oil -= stolenOil;

                gameState.bases.splice(targetBaseIndex, 1);
                player.combatLog = "💥 OUTPOST DESTROYED! Shattered enemy base in Sector " + targetBase.sector + ". Looted +" + stolenSteel + " Steel / +" + stolenOil + " Oil!";
                targetPlayer.combatLog = "⚠️ ALARM: Your base in Sector " + targetBase.sector + " was vaporized by " + player.id + "!";

                // Attacking survivors deploy safely as a stationed army in the conquered sector
                gameState.stationedTroops.push({
                    id: "Army_" + Math.floor(Math.random() * 100000),
                    ownerId: troop.ownerId,
                    sector: troop.targetSector,
                    tankCount: attackingForce
                });
                return;
            } else {
                player.combatLog = "💀 OUTPOST ASSAULT FAILED: Your units were liquidated by defense turrets at Sector " + targetBase.sector + ".";
                return;
            }
        }
    }

    // Normal safe arrival or joining existing units in a vacant/friendly field
    let existingArmy = gameState.stationedTroops.find(t => t.sector === troop.targetSector && t.ownerId === troop.ownerId);
    if (existingArmy) {
        existingArmy.tankCount += troop.tankCount;
    } else {
        gameState.stationedTroops.push({
            id: "Army_" + Math.floor(Math.random() * 100000),
            ownerId: troop.ownerId,
            sector: troop.targetSector,
            tankCount: troop.tankCount
        });
    }
    player.combatLog = "📍 Fleet arrived and established position in Sector " + troop.targetSector + ".";
}

// --- NETWORK COMMUNICATION & MATCHMAKING ---
wss.on('connection', (ws) => {
    const playerId = "Player_" + Math.floor(Math.random() * 1000);
    
    gameState.players[playerId] = {
        id: playerId,
        steel: 300, 
        steelRate: 5, 
        oil: 200, 
        oilRate: 3, 
        turrets: 0,
        lastUpdateTime: Date.now(),
        combatLog: "Tactical uplink established. Fabricate units and issue sector commands."
    };

    deployStarterBase(playerId);
    ws.send(JSON.stringify({ type: 'init', id: playerId }));

    ws.on('message', (message) => {
        const data = JSON.parse(message);
        const player = gameState.players[playerId];
        if (!player) return;

        updateResources(player);

        if (data.action === 'respawn') {
            const currentBases = gameState.bases.filter(b => b.ownerId === playerId).length;
            if (currentBases === 0) {
                player.steel = 300;
                player.oil = 200;
                player.turrets = 0;
                player.combatLog = "🔄 Command node re-established.";
                deployStarterBase(playerId);
            }
            return;
        }

        if (data.action === 'buildTank') {
            const qty = Math.max(1, parseInt(data.quantity) || 1);
            const reqSteel = gameState.cost.tank.steel * qty;
            const reqOil = gameState.cost.tank.oil * qty;

            if (player.steel >= reqSteel && player.oil >= reqOil) {
                // Find user's home sector to spawn tanks directly into the stationed zone
                let myBases = gameState.bases.filter(b => b.ownerId === playerId);
                let spawnSector = myBases.length > 0 ? myBases[0].sector : 1;

                player.steel -= reqSteel;
                player.oil -= reqOil;

                let existingArmy = gameState.stationedTroops.find(t => t.sector === spawnSector && t.ownerId === playerId);
                if (existingArmy) {
                    existingArmy.tankCount += qty;
                } else {
                    gameState.stationedTroops.push({
                        id: "Army_" + Math.floor(Math.random() * 100000),
                        ownerId: playerId,
                        sector: spawnSector,
                        tankCount: qty
                    });
                }
                player.combatLog = "🏭 Fabricated +" + qty + " Panzers directly inside Sector " + spawnSector + ".";
            } else { player.combatLog = "⚠️ Insufficient resources for batch tank build!"; }
        }

        if (data.action === 'buildTurret') {
            const qty = Math.max(1, parseInt(data.quantity) || 1);
            const reqSteel = gameState.cost.turret.steel * qty;
            const reqOil = gameState.cost.turret.oil * qty;

            if (player.steel >= reqSteel && player.oil >= reqOil) {
                player.steel -= reqSteel;
                player.oil -= reqOil;
                player.turrets += qty;
                player.combatLog = "🛡️ Heavy Defensive Grids updated: +" + qty + " Turrets.";
            } else { player.combatLog = "⚠️ Insufficient resources for turrets!"; }
        }

        if (data.action === 'buildBase' && data.sector) {
            const targetSector = parseInt(data.sector);
            if (targetSector >= 1 && targetSector <= 10) {
                // RULE CRITICAL BLOCK: Check if enemy troops are currently holding this ground!
                const hostileTroopsExist = gameState.stationedTroops.some(t => t.sector === targetSector && t.ownerId !== playerId);
                if (hostileTroopsExist) {
                    player.combatLog = "🚫 CONSTRUCTION DENIED: Sector " + targetSector + " is occupied by hostile forces! Clear them out first.";
                    return;
                }

                const sectorBasesCount = gameState.bases.filter(b => b.sector === targetSector).length;
                if (sectorBasesCount >= 5) {
                    player.combatLog = "🚫 Grid Limit: Sector " + targetSector + " is at maximum base capacity (5).";
                    return;
                }

                if (player.steel >= gameState.cost.base.steel && player.oil >= gameState.cost.base.oil) {
                    player.steel -= gameState.cost.base.steel;
                    player.oil -= gameState.cost.base.oil;
                    gameState.bases.push({
                        id: "Base_" + Math.floor(Math.random() * 10000),
                        ownerId: player.id,
                        sector: targetSector
                    });
                    player.combatLog = "🚀 New outpost operational in Sector " + targetSector + "!";
                } else { player.combatLog = "⚠️ Insufficient resources to secure new base infrastructure."; }
            }
        }

        // DOUBLE CLICK SECTOR REDIRECTION COMMAND
        if (data.action === 'moveStationedArmy' && data.armyId && data.targetSector) {
            const targetSector = parseInt(data.targetSector);
            if (targetSector < 1 || targetSector > 10) return;

            let armyIdx = gameState.stationedTroops.findIndex(t => t.id === data.armyId && t.ownerId === playerId);
            if (armyIdx === -1) return;

            let army = gameState.stationedTroops[armyIdx];
            let dispatchQty = army.tankCount;

            const sectorDistance = Math.abs(targetSector - army.sector) || 1;
            const travelDurationMs = sectorDistance * 2000;

            // Take them out of stationed lists and put them into moving flight path records
            gameState.troopMovements.push({
                id: "Troop_" + Math.floor(Math.random() * 100000),
                ownerId: playerId,
                tankCount: dispatchQty,
                originSector: army.sector,
                targetSector: targetSector,
                currentSector: army.sector,
                startTime: Date.now(),
                arrivalTime: Date.now() + travelDurationMs,
                progress: 0
            });

            player.combatLog = "⚡ Armored March: Dispatched " + dispatchQty + " tanks from Sector " + army.sector + " heading to Sector " + targetSector + "...";
            gameState.stationedTroops.splice(armyIdx, 1);
        }
    });

    ws.on('close', () => {
        delete gameState.players[playerId];
        gameState.bases = gameState.bases.filter(b => b.ownerId !== playerId);
        gameState.troopMovements = gameState.troopMovements.filter(t => t.ownerId !== playerId);
        gameState.stationedTroops = gameState.stationedTroops.filter(t => t.ownerId !== playerId);
    });
});

function deployStarterBase(playerId) {
    let spawnSector = -1;
    let vacantSectors = [];
    for (let s = 1; s <= 10; s++) {
        if (gameState.bases.filter(b => b.sector === s).length === 0) vacantSectors.push(s);
    }
    if (vacantSectors.length > 0) {
        spawnSector = vacantSectors[Math.floor(Math.random() * vacantSectors.length)];
    } else {
        let availableSectors = [];
        for (let s = 1; s <= 10; s++) {
            if (gameState.bases.filter(b => b.sector === s).length < 5) availableSectors.push(s);
        }
        spawnSector = availableSectors.length > 0 ? availableSectors[Math.floor(Math.random() * availableSectors.length)] : Math.floor(Math.random() * 10) + 1;
    }
    gameState.bases.push({
        id: "Base_" + Math.floor(Math.random() * 10000),
        ownerId: playerId,
        sector: spawnSector
    });
}

// --- HTML FRONTEND INTERFACE ---
const htmlContent = `
<!DOCTYPE html>
<html>
<head>
    <title>Panzer Sectors v7: Tactical Map Engine</title>
    <style>
        body { font-family: 'Courier New', monospace; background: #060906; color: #00ff66; padding: 20px; user-select: none; }
        .container { max-width: 1300px; margin: 0 auto; border: 2px solid #00ff66; padding: 20px; background: #0b110b; box-shadow: 0 0 15px rgba(0,255,102,0.2); }
        .grid-header { display: flex; justify-content: space-between; align-items: center; border-bottom: 2px solid #00ff66; padding-bottom: 10px; }
        .control-panel { display: flex; gap: 20px; margin: 20px 0; background: #121a12; padding: 15px; border: 1px dashed #00ff66; }
        .control-box { display: flex; align-items: center; gap: 10px; }
        button { background: #00ff66; color: black; border: none; padding: 10px 15px; font-weight: bold; cursor: pointer; font-family: monospace; }
        button:hover { background: #009933; color: white; }
        .def-btn { background: #00ccff; } .def-btn:hover { background: #006688; }
        .base-btn { background: #ffcc00; } .base-btn:hover { background: #aa8800; }
        .action-input { background:#000; color:#00ff66; border:1px solid #00ff66; padding:8px; font-family:monospace; font-weight:bold; width: 60px; text-align: center;}
        
        .log-box { background: #000; border: 1px solid #00ff66; padding: 12px; margin: 15px 0; color: #ffcc00; font-size: 13px; }
        .transit-container { background: #121a12; border: 1px solid #ffcc00; padding: 15px; margin-top: 20px; }
        .transit-row { display: flex; align-items: center; justify-content: space-between; font-size: 12px; padding: 4px 0; border-bottom: 1px solid #223322; }
        .progress-bar-bg { width: 120px; background: #222; height: 8px; border: 1px solid #ffcc00; }
        .progress-bar-fill { height: 100%; background: #ffcc00; width: 0%; }
        
        .map-grid { display: grid; grid-template-columns: repeat(5, 1fr); gap: 15px; margin-top: 15px; }
        .sector-card { border: 1px solid #224422; background: #0d160d; padding: 12px; min-height: 280px; border-radius: 4px; display: flex; flex-direction: column; cursor: pointer; transition: 0.2s; }
        .sector-card:hover { border-color: #00ff66; background: #112211; }
        .sector-num { font-weight: bold; color: #ffcc00; border-bottom: 1px solid #224422; padding-bottom: 5px; font-size:13px; display:flex; justify-content:space-between; }
        
        /* Tactical Selection Rules Styles */
        .stationed-army-node { background: rgba(255, 204, 0, 0.1); border: 1px solid #ffcc00; border-radius: 4px; padding: 6px; margin: 6px 0; display: flex; align-items: center; gap: 8px; cursor: pointer; }
        .stationed-army-node.selected-army { border: 2px solid #00ff66; background: rgba(0, 255, 102, 0.15); box-shadow: 0 0 8px #00ff66; }
        .mini-tank-sprite { width: 24px; height: 18px; }
        
        .base-graphic { text-align: center; font-size: 22px; padding: 2px 0; }
        .node-details { font-size: 11px; text-align: center; background: rgba(0,0,0,0.4); padding: 4px; border-radius: 3px; }
        .my-node { border: 1px solid #00ff66; color: #00ff66; padding: 2px; margin-bottom: 4px; }
        .enemy-node { border: 1px solid #ff3333; color: #ff8888; padding: 2px; margin-bottom: 4px; }
        
        .defeat-overlay { position: fixed; top:0; left:0; width:100vw; height:100vh; background: rgba(15, 0, 0, 0.96); z-index: 9999; display: none; align-items: center; justify-content: center; }
        .defeat-box { text-align: center; padding: 40px; border: 2px solid #ff3333; background: #000; box-shadow: 0 0 30px #ff3333; }
        .instruction-banner { font-size: 11px; color: #ffcc00; margin: 10px 0; background: #222211; padding: 6px; text-align: center; border: 1px solid #554411; }
    </style>
</head>
<body>

    <div id="defeatScreen" class="defeat-overlay">
        <div class="defeat-box">
            <h1 style="color:#ff3333; font-size:36px; margin-bottom:20px;">💥 ANNIHILATION DETECTED 💥</h1>
            <p style="color:#aaa; margin-bottom:30px;">All active grid base systems have dropped offline.</p>
            <button onclick="requestRespawn()" style="background:#ff3333; color:white; padding:15px 30px;">RE-DEPLOY STRATEGIC ASSETS</button>
        </div>
    </div>

    <div class="container">
        <div class="grid-header">
            <h2>[ STRATEGIC MATRIX MAP: PANZER SECTORS v7 ]</h2>
            <div>COMMAND ID: <span id="myId" style="color:#00ccff; font-weight:bold;">UPLINKING...</span></div>
        </div>

        <div style="font-size:13px; margin-top:10px;">
            Steel: <span id="statSteel" style="color:#00ff66; font-weight:bold;">0</span> | 
            Oil: <span id="statOil" style="color:#00ff66; font-weight:bold;">0</span> | 
            Defensive Grids: <span id="statTurrets" style="color:#00ccff; font-weight:bold;">0</span> |
            Global Efficiency: <span id="statMult" style="color:#ff99ff; font-weight:bold;">100%</span>
        </div>

        <div class="instruction-banner">
            🎮 <strong>TACTICAL DIRECTIVES:</strong> Left-click any yellow or green army box inside a sector to <strong>Select</strong> it. Then, <strong>Double-Click</strong> any Sector Card block to command it to March there!
        </div>
        
        <div class="control-panel">
            <div class="control-box">
                <label style="font-size:11px; color:#ffcc00;">FABRICATE COUNT:</label>
                <input type="number" id="tankQty" min="1" value="1" class="action-input">
                <button onclick="buildTanksBatch()">🏭 ASSEMBLE PANZERS</button>
            </div>
            <div class="control-box">
                <input type="number" id="turretQty" min="1" value="1" class="action-input">
                <button class="def-btn" onclick="buildTurretsBatch()">🛡️ ANCHOR DEFENSES</button>
            </div>
            <div class="control-box" style="margin-left:auto;">
                <label style="font-size:11px; color:#ffcc00;">BUILD OUTPOST AT SECTOR (1-10):</label>
                <input type="number" id="baseSectorInput" min="1" max="10" value="1" class="action-input">
                <button class="base-btn" onclick="deployBaseAtChoice()">🏢 BUILD BASE</button>
            </div>
        </div>
        
        <div class="log-box">
            <strong>📡 LIVE FEED:</strong> <span id="combatLog">Uplinking grid coordinate systems...</span>
        </div>

        <div class="transit-container">
            <div style="color:#ffcc00; font-weight:bold; margin-bottom:8px;">📡 TRANSIT MONITOR SYSTEM</div>
            <div id="transitList" style="color:#aaa; font-size:12px;">No active armor units moving within sectors.</div>
        </div>

        <h3 style="margin-top:25px; border-left:4px solid #00ff66; padding-left:8px;">Tactical Real-Time Sector Deployment Grid</h3>
        <div class="map-grid" id="mapGrid"></div>
    </div>

    <script>
        const ws = new WebSocket('ws://localhost:3000');
        let myId = "";
        let selectedArmyId = null; 
        
        const tankAssetUri = "data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32' fill='%23ffcc00'><rect x='4' y='16' width='24' height='8' rx='2'/><rect x='10' y='8' width='10' height='8'/><rect x='18' y='10' width='12' height='3'/><circle cx='8' cy='24' r='2' fill='black'/><circle cx='16' cy='24' r='2' fill='black'/><circle cx='24' cy='24' r='2' fill='black'/></svg>";

        ws.onmessage = (event) => {
            const data = JSON.parse(event.data);
            if (data.type === 'init') {
                myId = data.id;
                document.getElementById('myId').innerText = myId;
            }
            
            if (data.type === 'update') {
                const me = data.state.players[myId];
                if (me) {
                    document.getElementById('statSteel').innerText = Math.floor(me.steel);
                    document.getElementById('statOil').innerText = Math.floor(me.oil);
                    document.getElementById('statTurrets').innerText = me.turrets;
                    document.getElementById('combatLog').innerText = me.combatLog;
                    
                    const myBases = data.state.bases.filter(b => b.ownerId === myId).length;
                    document.getElementById('statMult').innerText = (100 + (myBases * 50)) + "%";

                    document.getElementById('defeatScreen').style.display = (myBases === 0) ? 'flex' : 'none';
                }
                
                // Sync Transit lists
                const transitList = document.getElementById('transitList');
                if (data.state.troopMovements.length === 0) {
                    transitList.innerHTML = "<div>No active armor units moving within sectors.</div>";
                } else {
                    transitList.innerHTML = "";
                    data.state.troopMovements.forEach(t => {
                        const row = document.createElement('div');
                        row.className = 'transit-row';
                        const isMine = t.ownerId === myId;
                        
                        let labelStyle = isMine ? 'color:#00ff66;font-weight:bold;' : 'color:#ff3333;';
                        let labelText = isMine ? '[YOURS] ' : '[ENEMY] ';
                        
                        row.innerHTML = '<span style="' + labelStyle + '">' + labelText + t.tankCount + ' Panzers marching to Sector ' + t.targetSector + '</span>' +
                            '<div style="display:flex;align-items:center;gap:15px;">' +
                                '<span>Passing Sector: <strong>' + t.currentSector + '</strong></span>' +
                                '<div class="progress-bar-bg"><div class="progress-bar-fill" style="width:' + t.progress + '%"></div></div>' +
                                '<span>' + t.progress + '%</span>' +
                            '</div>';
                        transitList.appendChild(row);
                    });
                }

                // Render Sector Map Grid
                const gridElement = document.getElementById('mapGrid');
                gridElement.innerHTML = "";
                
                for (let s = 1; s <= 10; s++) {
                    const sectorCard = document.createElement('div');
                    sectorCard.className = 'sector-card';
                    
                    // Double Click Event to Move Selected Army to this Sector Space
                    sectorCard.ondblclick = (e) => {
                        e.stopPropagation();
                        if (selectedArmyId) {
                            ws.send(JSON.stringify({
                                action: 'moveStationedArmy',
                                armyId: selectedArmyId,
                                targetSector: s
                            }));
                            selectedArmyId = null; 
                        }
                    };

                    const sectorBases = data.state.bases.filter(b => b.sector === s);
                    const headerDiv = document.createElement('div');
                    headerDiv.className = 'sector-num';
                    headerDiv.innerHTML = '<span>SECTOR 0' + s + '</span><span style="color:#888;">[' + sectorBases.length + '/5 Bases]</span>';
                    sectorCard.appendChild(headerDiv);
                    
                    // Render Stationed Armies inside Sector
                    const stationedHere = data.state.stationedTroops.filter(t => t.sector === s);
                    stationedHere.forEach(army => {
                        const armyDiv = document.createElement('div');
                        armyDiv.className = 'stationed-army-node';
                        if (selectedArmyId === army.id) armyDiv.classList.add('selected-army');
                        
                        const isMine = army.ownerId === myId;
                        armyDiv.style.borderColor = isMine ? '#00ff66' : '#ff3333';
                        armyDiv.style.color = isMine ? '#00ff66' : '#ff8888';

                        let parsedOwner = isMine ? 'You' : army.ownerId.substring(7);
                        armyDiv.innerHTML = '<img src="' + tankAssetUri + '" class="mini-tank-sprite"> <strong>x' + army.tankCount + '</strong> <span style="font-size:9px;color:#aaa;">(' + parsedOwner + ')</span>';
                        
                        // Click to Select Army
                        armyDiv.onclick = (e) => {
                            e.stopPropagation(); // Stop parent bubble trigger
                            if (isMine) {
                                selectedArmyId = (selectedArmyId === army.id) ? null : army.id;
                                ws.send(JSON.stringify({ action: 'refresh' })); // Instantly refresh GUI highlight
                            }
                        };
                        sectorCard.appendChild(armyDiv);
                    });

                    // Render Outposts
                    if (sectorBases.length > 0) {
                        sectorBases.forEach(b => {
                            const node = document.createElement('div');
                            node.className = (b.ownerId === myId) ? 'my-node' : 'enemy-node';
                            
                            let emoji = (b.ownerId === myId) ? '🏢' : '🏭';
                            let detailText = (b.ownerId === myId) ? '⚙️ YOUR BASE' : '🚩 ENEMY OUTPOST';
                            
                            node.innerHTML = '<div class="base-graphic">' + emoji + '</div>' +
                                             '<div class="node-details">' + detailText + '</div>';
                            sectorCard.appendChild(node);
                        });
                    }
                    gridElement.appendChild(sectorCard);
                }
            }
        };

        function buildTanksBatch() {
            const qty = document.getElementById('tankQty').value;
            ws.send(JSON.stringify({ action: 'buildTank', quantity: qty }));
        }
        function buildTurretsBatch() {
            const qty = document.getElementById('turretQty').value;
            ws.send(JSON.stringify({ action: 'buildTurret', quantity: qty }));
        }
        function deployBaseAtChoice() {
            const sector = document.getElementById('baseSectorInput').value;
            ws.send(JSON.stringify({ action: 'buildBase', sector: sector }));
        }
        function requestRespawn() {
            ws.send(JSON.stringify({ action: 'respawn' }));
        }
    </script>
</body>
</html>
`;

server.listen(3000, () => console.log('RTS System v7 online! Visit http://localhost:3000'));