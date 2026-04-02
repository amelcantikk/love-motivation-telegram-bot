const { default: makeWASocket, DisconnectReason, useMultiFileAuthState } = require('@whiskeysockets/baileys');
const pino = require('pino');
const { Boom } = require('@hapi/boom');
const { google } = require('googleapis');
const fs = require('fs');

// ==================== KONFIGURASI ====================

// Spreadsheet IDs (DATA PRIBADI EL!)
const SPREADSHEET_IDS = {
    tunjangan: '1itk0gMWw7RxWGA3nnjGCV7BpF0WXBDBuVmVBDFo1CkM',
    perjalanan: '1z8fs0SVH0jfmYNJU3c0BzCr7q38I2E-YzX0xL4lRjSM'
};

// Info Kontak BPKP
const CONTACT_INFO = {
    name: 'Perwakilan BPKP Provinsi Sumatera Barat',
    address: 'Jl. Bypass KM 14, Aie Pacah, Sungai Sapih, Kuranji, Padang',
    phone: '+62 751 462777',
    extension: 'ext. 456'  // Extension bagian keuangan
};

// File paths
const HISTORY_FILE = './user_history.json';

// ==================== CACHE CONFIGURATION (OPTIMIZED!) ====================

const CACHE_CONFIG = {
    TTL: 300000,  // 5 menit
    MAX_SIZE: 1000,  // 1000 entries
    CLEANUP_INTERVAL: 60000
};

// Cache storage
const cache = {
    data: new Map(),
    stats: {
        hits: 0,
        misses: 0,
        size: 0,
        errors: 0
    }
};

// ==================== REQUEST QUEUE (NEW!) ====================

const REQUEST_QUEUE = {
    queue: [],
    processing: false,
    maxConcurrent: 5,  // Max 5 request bersamaan ke Google Sheets
    activeRequests: 0,
    stats: {
        total: 0,
        success: 0,
        failed: 0,
        queued: 0
    }
};

// ==================== SESSION MANAGEMENT (NEW!) ====================

const SESSION_CONFIG = {
    timeout: 1800000,  // 30 menit
    cleanupInterval: 600000  // Cleanup tiap 10 menit
};

// ==================== CACHE FUNCTIONS ====================

// Generate cache key
function getCacheKey(type, ...params) {
    return `${type}:${params.join(':')}`;
}

// Get from cache
function getCached(key) {
    const cached = cache.data.get(key);
    
    if (!cached) {
        cache.stats.misses++;
        return null;
    }
    
    // Check if expired
    if (Date.now() - cached.timestamp > CACHE_CONFIG.TTL) {
        cache.data.delete(key);
        cache.stats.misses++;
        return null;
    }
    
    cache.stats.hits++;
    console.log(`[CACHE] ✅ HIT | Key: ${key.substring(0, 30)}... | Age: ${Math.round((Date.now() - cached.timestamp) / 1000)}s`);
    return cached.data;
}

// Set to cache
function setCache(key, data) {
    // Check max size
    if (cache.data.size >= CACHE_CONFIG.MAX_SIZE) {
        // Delete oldest entry
        const firstKey = cache.data.keys().next().value;
        cache.data.delete(firstKey);
    }
    
    cache.data.set(key, {
        data: data,
        timestamp: Date.now()
    });
    
    cache.stats.size = cache.data.size;
    console.log(`[CACHE] 💾 SET | Key: ${key.substring(0, 30)}... | Size: ${cache.data.size}`);
}

// Clear expired cache entries
function cleanupCache() {
    const now = Date.now();
    let removed = 0;
    
    for (const [key, value] of cache.data.entries()) {
        if (now - value.timestamp > CACHE_CONFIG.TTL) {
            cache.data.delete(key);
            removed++;
        }
    }
    
    cache.stats.size = cache.data.size;
    
    if (removed > 0) {
        console.log(`[CACHE] 🧹 CLEANUP | Removed: ${removed} | Remaining: ${cache.data.size}`);
    }
}

// Get cache stats
function getCacheStats() {
    const total = cache.stats.hits + cache.stats.misses;
    const hitRate = total > 0 ? ((cache.stats.hits / total) * 100).toFixed(1) : 0;
    
    return {
        hits: cache.stats.hits,
        misses: cache.stats.misses,
        hitRate: `${hitRate}%`,
        size: cache.stats.size,
        maxSize: CACHE_CONFIG.MAX_SIZE,
        errors: cache.stats.errors
    };
}

// Start cache cleanup interval
setInterval(cleanupCache, CACHE_CONFIG.CLEANUP_INTERVAL);

// ==================== REQUEST QUEUE FUNCTIONS (NEW!) ====================

// Queue a request to Google Sheets
async function queueRequest(fn, requestName = 'unknown') {
    return new Promise((resolve, reject) => {
        REQUEST_QUEUE.stats.queued++;
        REQUEST_QUEUE.queue.push({ 
            fn, 
            resolve, 
            reject, 
            requestName,
            timestamp: Date.now() 
        });
        
        console.log(`[QUEUE] 📥 Added: ${requestName} | Queue size: ${REQUEST_QUEUE.queue.length}`);
        processQueue();
    });
}

// Process queued requests
async function processQueue() {
    if (REQUEST_QUEUE.processing) return;
    REQUEST_QUEUE.processing = true;
    
    while (REQUEST_QUEUE.queue.length > 0 && 
           REQUEST_QUEUE.activeRequests < REQUEST_QUEUE.maxConcurrent) {
        
        const { fn, resolve, reject, requestName, timestamp } = REQUEST_QUEUE.queue.shift();
        REQUEST_QUEUE.activeRequests++;
        REQUEST_QUEUE.stats.total++;
        
        const waitTime = Date.now() - timestamp;
        console.log(`[QUEUE] ⚙️ Processing: ${requestName} | Wait: ${waitTime}ms | Active: ${REQUEST_QUEUE.activeRequests}`);
        
        // Execute with retry mechanism
        executeWithRetry(fn, 3, 2000)
            .then(result => {
                REQUEST_QUEUE.stats.success++;
                resolve(result);
            })
            .catch(error => {
                REQUEST_QUEUE.stats.failed++;
                console.error(`[QUEUE] ❌ Failed: ${requestName} | Error: ${error.message}`);
                reject(error);
            })
            .finally(() => {
                REQUEST_QUEUE.activeRequests--;
                console.log(`[QUEUE] ✅ Completed: ${requestName} | Active: ${REQUEST_QUEUE.activeRequests} | Remaining: ${REQUEST_QUEUE.queue.length}`);
                
                // Continue processing
                if (REQUEST_QUEUE.queue.length > 0) {
                    setTimeout(processQueue, 100);
                }
            });
    }
    
    REQUEST_QUEUE.processing = false;
}

// Execute function with retry
async function executeWithRetry(fn, maxRetries = 3, delayMs = 2000) {
    let lastError;
    
    for (let attempt = 1; attempt <= maxRetries; attempt++) {
        try {
            return await fn();
        } catch (error) {
            lastError = error;
            console.error(`[RETRY] ⚠️ Attempt ${attempt}/${maxRetries} failed: ${error.message}`);
            
            if (attempt < maxRetries) {
                await new Promise(resolve => setTimeout(resolve, delayMs));
            }
        }
    }
    
    throw lastError;
}

// Get queue stats
function getQueueStats() {
    return {
        queueSize: REQUEST_QUEUE.queue.length,
        activeRequests: REQUEST_QUEUE.activeRequests,
        totalProcessed: REQUEST_QUEUE.stats.total,
        successful: REQUEST_QUEUE.stats.success,
        failed: REQUEST_QUEUE.stats.failed,
        queued: REQUEST_QUEUE.stats.queued,
        successRate: REQUEST_QUEUE.stats.total > 0 
            ? `${((REQUEST_QUEUE.stats.success / REQUEST_QUEUE.stats.total) * 100).toFixed(1)}%`
            : '0%'
    };
}

// ==================== SESSION CLEANUP (NEW!) ====================

function cleanupInactiveSessions(sessions) {
    const now = Date.now();
    let removed = 0;
    
    for (const [key, session] of Object.entries(sessions)) {
        if (!session.lastActivity) {
            session.lastActivity = now;
        }
        
        if (now - session.lastActivity > SESSION_CONFIG.timeout) {
            delete sessions[key];
            removed++;
            console.log(`[SESSION] 🧹 Removed inactive: ${key.slice(-15)}`);
        }
    }
    
    if (removed > 0) {
        console.log(`[SESSION] 🧹 CLEANUP | Removed: ${removed} | Active: ${Object.keys(sessions).length}`);
    }
}

// ==================== GOOGLE SHEETS SETUP ====================

const auth = new google.auth.GoogleAuth({
    keyFile: 'credentials.json',
    scopes: ['https://www.googleapis.com/auth/spreadsheets.readonly'],
});

const sheets = google.sheets({ version: 'v4', auth });

// ==================== UTILITY FUNCTIONS ====================

// Initialize files
function initializeFiles() {
    if (!fs.existsSync(HISTORY_FILE)) {
        fs.writeFileSync(HISTORY_FILE, JSON.stringify({}));
    }
}

// Load user history
function loadHistory() {
    try {
        const data = fs.readFileSync(HISTORY_FILE, 'utf8');
        return JSON.parse(data);
    } catch (error) {
        return {};
    }
}

// Save user history
function saveHistory(history) {
    fs.writeFileSync(HISTORY_FILE, JSON.stringify(history, null, 2));
}

// Add to history
function addToHistory(userNumber, queryData) {
    const history = loadHistory();
    if (!history[userNumber]) {
        history[userNumber] = [];
    }
    
    history[userNumber].unshift({
        timestamp: new Date().toISOString(),
        ...queryData
    });
    
    if (history[userNumber].length > 50) {
        history[userNumber] = history[userNumber].slice(0, 50);
    }
    
    saveHistory(history);
}

// Get today's history only
function getTodayHistory(userNumber) {
    const history = loadHistory();
    if (!history[userNumber]) {
        return [];
    }
    
    const today = new Date().toDateString();
    
    return history[userNumber].filter(query => {
        const queryDate = new Date(query.timestamp).toDateString();
        return queryDate === today;
    });
}

// Format bulan name
function getBulanName(bulan) {
    const bulanNames = [
        'Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni',
        'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'
    ];
    return bulanNames[parseInt(bulan) - 1] || bulan;
}

// Format currency
function formatCurrency(amount) {
    const cleanAmount = String(amount).replace(/\./g, '');
    return 'Rp ' + parseInt(cleanAmount).toLocaleString('id-ID');
}

// Format time elapsed
function getTimeElapsed(timestamp) {
    const now = new Date();
    const then = new Date(timestamp);
    const diffMs = now - then;
    const diffMins = Math.floor(diffMs / 60000);
    
    if (diffMins < 1) return 'Baru saja';
    if (diffMins < 60) return `${diffMins} menit lalu`;
    
    const diffHours = Math.floor(diffMins / 60);
    if (diffHours < 24) return `${diffHours} jam lalu`;
    
    const diffDays = Math.floor(diffHours / 24);
    if (diffDays === 1) return 'Kemarin';
    return `${diffDays} hari lalu`;
}

// Check if message is a bot command
function isBotCommand(text) {
    const commands = [
        'menu', 'mulai', 'start', 'halo', 'hai', 'hi', 'hy', 'tes',
        'help', 'bantuan',
        'riwayat', 'history',
        'ulangi', 'repeat',
        'stats', 'statistik', 'status',
        '0', '1', '2', '3',
        'ya', 'yes', 'tidak', 'no'
    ];
    
    // Check if it's a simple command
    if (commands.includes(text.toLowerCase().trim())) {
        return true;
    }
    
    // Check if it's a number (bulan, tahun, etc)
    if (/^\d+$/.test(text.trim())) {
        return true;
    }
    
    // Check if it's a range format (1-3)
    if (/^\d+-\d+$/.test(text.trim())) {
        return true;
    }
    
    // Check if it's NIP format (18 digit)
    if (/^\d{18}$/.test(text.trim())) {
        return true;
    }
    
    // Check if it's rekening format (4 digit)
    if (/^\d{4}$/.test(text.trim())) {
        return true;
    }
    
    // Check if it's ID CS format
    if (/^\d{6}-\d{1}$/.test(text.trim())) {
        return true;
    }
    
    return false;
}

// ==================== GOOGLE SHEETS FUNCTIONS (WITH QUEUE!) ====================

// Helper: Parse value dari spreadsheet
function parseValue(val) {
    if (!val || val === '0') return 0;
    const cleanVal = String(val).replace(/\./g, '');
    return parseInt(cleanVal) || 0;
}

// Helper: Get sheet name berdasarkan bulan
function getSheetNameByMonth(bulan) {
    return 'PASTE DATA POTONGAN';
}

// ==================== BUG FIX #1: Nama kolom disesuaikan dengan header sheets ====================
// Helper: Extract potongan dari row (HANYA yang > 0)
function extractPotongan(row) {
    const potongan = {};
    
    const potonganMap = [
        { col: 6,  name: 'SUKARELA' },
        { col: 7,  name: 'WAJIB' },
        { col: 8,  name: 'PINJAMAN KOPERASI' },
        { col: 9,  name: 'PINJAMAN DHARMA WANITA' },
        { col: 10, name: 'ARISAN PEGAWAI' },
        { col: 11, name: 'VOUCHER KOPERASI' },
        { col: 12, name: 'POT OIKUMENE' },
        { col: 13, name: 'ARISAN KECIL' },
        { col: 14, name: 'POT WIFI' },
        { col: 15, name: 'BANK BTN' },
        { col: 16, name: 'KAS STRUKTURAL' },
        { col: 17, name: 'ARISAN DW' },
        { col: 18, name: 'UANG DUKA PUSAT' },
        { col: 19, name: 'ZAKAT' },
        { col: 20, name: 'MESJID BPKP' },
        { col: 21, name: 'INFAQ' },
        { col: 22, name: 'TABUNGAN QURBAN' },
        { col: 23, name: 'SOSIAL TU' },
        { col: 24, name: 'SOSIAL DW' },
        { col: 25, name: 'ARISAN SOSIAL KARYAWATI' },
        { col: 26, name: 'POT Kebersihan Rudin' },
        { col: 27, name: 'Potongan Badminton' },
        { col: 28, name: 'Potongan Lain-Lain + Futsal' },  // ✅ FIX: nama disesuaikan dengan sheets
    ];
    
    potonganMap.forEach(item => {
        const nilai = parseValue(row[item.col]);
        if (nilai > 0) {
            potongan[item.name] = nilai;
        }
    });
    
    return potongan;
}

// Get data tunjangan untuk 1 bulan (WITH CACHE + QUEUE!)
async function getDataTunjangan(nip, noRekening, bulan) {
    const cacheKey = getCacheKey('tunjangan', nip, noRekening, bulan);
    const cached = getCached(cacheKey);
    
    if (cached) {
        return cached;
    }
    
    console.log(`[CACHE] ❌ MISS | Queueing request to Google Sheets...`);
    
    return queueRequest(async () => {
        try {
            const sheetName = getSheetNameByMonth(bulan);
            
            const response = await sheets.spreadsheets.values.get({
                spreadsheetId: SPREADSHEET_IDS.tunjangan,
                range: `${sheetName}!A:AE`,
            });

            const rows = response.data.values;
            if (!rows || rows.length === 0) {
                return null;
            }

            const dataRows = rows.slice(1);
            const bulanName = getBulanName(bulan);
            
            const row = dataRows.find(r => {
                const rowNip = r[2]?.trim() || '';
                const rowRekening = r[1]?.trim() || '';
                const rowBulan = r[30]?.trim() || '';
                const last4Digits = rowRekening.slice(-4);
                
                return rowNip === nip && 
                       last4Digits === noRekening && 
                       rowBulan === bulanName;
            });

            if (!row) {
                return null;
            }

            const data = {
                nip: row[2],
                noRekening: row[1]?.slice(-4),
                bulan: bulan,
                potongan: extractPotongan(row)
            };
            
            setCache(cacheKey, data);
            return data;
        } catch (error) {
            cache.stats.errors++;
            throw error;
        }
    }, `Tunjangan-${nip.slice(-4)}-${bulan}`);
}

// Get data tunjangan untuk periode bulan (range)
async function getDataTunjanganRange(nip, noRekening, bulanAwal, bulanAkhir) {
    try {
        const results = [];
        for (let i = parseInt(bulanAwal); i <= parseInt(bulanAkhir); i++) {
            const data = await getDataTunjangan(nip, noRekening, i.toString());
            if (data) {
                results.push(data);
            }
        }
        return results;
    } catch (error) {
        throw error;
    }
}

// Get data tunjangan untuk total tahunan (12 bulan)
async function getDataTunjanganAnnual(nip, noRekening, tahun) {
    try {
        const results = [];
        for (let i = 1; i <= 12; i++) {
            const data = await getDataTunjangan(nip, noRekening, i.toString());
            if (data) {
                results.push(data);
            }
        }
        return results;
    } catch (error) {
        throw error;
    }
}

// ==================== BUG FIX #2: Logika nominal perjalanan dinas ====================
// Kolom (index dari 0):
//   B  = index 1  → ID CS
//   L  = index 11 → Nilai CS     (dipakai kalau status = Pembebanan)
//   Q  = index 16 → Nilai SPJ    (dipakai kalau status = Verifikasi / Bendahara / Realisasi)
//   W  = index 22 → Status (Otomatis)

async function getDataPerjalanan(idCS) {
    const cacheKey = getCacheKey('perjalanan', idCS);
    const cached = getCached(cacheKey);
    
    if (cached) {
        return cached;
    }
    
    console.log(`[CACHE] ❌ MISS | Queueing request to Google Sheets...`);
    
    return queueRequest(async () => {
        try {
            const sheetName = '✏️INPUT PERJADIN';
            
            const response = await sheets.spreadsheets.values.get({
                spreadsheetId: SPREADSHEET_IDS.perjalanan,
                range: `${sheetName}!A:W`,
            });

            const rows = response.data.values;
            if (!rows || rows.length === 0) {
                return null;
            }

            const dataRows = rows.slice(1);
            const row = dataRows.find(r => r[1]?.trim() === idCS);

            if (!row) {
                return null;
            }

            // ✅ FIX: Status ada di kolom W (index 22)
            const status = row[22]?.trim() || '';

            // ✅ FIX: Logika pemilihan nominal sesuai permintaan El:
            //   - Pembebanan  → pakai Nilai CS  (kolom L, index 11)
            //   - Selain itu  → pakai Nilai SPJ (kolom R, index 17)
            let nominal;
            if (status === 'Pembebanan') {
                nominal = row[12] || '0';   // Nilai CS  (kolom M, index 12)
            } else {
                nominal = row[17] || '0';   // Nilai SPJ (kolom R, index 17)
            }

            const data = {
                idCS: row[1],
                tahun: new Date().getFullYear(),
                status: status,
                nominal: nominal
            };
            
            setCache(cacheKey, data);
            return data;
        } catch (error) {
            cache.stats.errors++;
            throw error;
        }
    }, `Perjalanan-${idCS}`);
}

// Check if sheet exists
async function checkSheetExists(sheetName, spreadsheetId) {
    try {
        const response = await sheets.spreadsheets.get({
            spreadsheetId: spreadsheetId,
        });
        
        const sheet = response.data.sheets.find(s => s.properties.title === sheetName);
        return !!sheet;
    } catch (error) {
        return false;
    }
}

// Check if data is available for a specific year
async function checkYearDataAvailability(tahun) {
    try {
        const currentYear = new Date().getFullYear();
        const firstYearWithData = 2026;
        
        if (tahun >= firstYearWithData && tahun <= currentYear) {
            return true;
        }
        
        return false;
    } catch (error) {
        return false;
    }
}

// ==================== MESSAGE FORMATTING (BALANCED VERSION) ====================

// Format tunjangan untuk 1 bulan
function formatTunjanganSingle(data) {
    const currentYear = new Date().getFullYear();
    
    let message = `📊 *INFORMASI POTONGAN TUNJANGAN KINERJA*\n\n`;
    message += `NIP: ${data.nip}\n`;
    message += `No. Rekening: ****${data.noRekening}\n`;
    message += `Bulan: ${getBulanName(data.bulan)} ${currentYear}\n\n`;
    message += `*Rincian Potongan:*\n`;
    
    let total = 0;
    let index = 1;
    Object.keys(data.potongan).forEach(nama => {
        const nilai = data.potongan[nama];
        message += `${index}. ${nama}: ${formatCurrency(nilai)}\n`;
        total += nilai;
        index++;
    });
    
    message += `\n💰 *TOTAL POTONGAN: ${formatCurrency(total)}*\n\n`;
    message += `Ketik *0* untuk kembali ke menu utama`;
    
    return message;
}

// Format tunjangan untuk periode bulan
function formatTunjanganRange(dataArray) {
    if (!dataArray || dataArray.length === 0) {
        return '❌ Data tidak ditemukan untuk periode yang diminta.';
    }
    
    const currentYear = new Date().getFullYear();
    
    let message = `📊 *INFORMASI POTONGAN TUNJANGAN KINERJA*\n\n`;
    message += `NIP: ${dataArray[0].nip}\n`;
    message += `No. Rekening: ****${dataArray[0].noRekening}\n`;
    message += `Periode: ${getBulanName(dataArray[0].bulan)} ${currentYear} - ${getBulanName(dataArray[dataArray.length-1].bulan)} ${currentYear}\n\n`;
    
    let grandTotal = 0;
    
    dataArray.forEach((data, idx) => {
        message += `*${idx + 1}. ${getBulanName(data.bulan)}*\n`;
        
        let subtotal = 0;
        let index = 1;
        Object.keys(data.potongan).forEach(nama => {
            const nilai = data.potongan[nama];
            message += `   ${index}. ${nama}: ${formatCurrency(nilai)}\n`;
            subtotal += nilai;
            index++;
        });
        
        message += `   Subtotal: ${formatCurrency(subtotal)}\n\n`;
        grandTotal += subtotal;
    });
    
    message += `💰 *TOTAL KESELURUHAN: ${formatCurrency(grandTotal)}*\n`;
    message += `Jumlah Bulan: ${dataArray.length} bulan\n\n`;
    message += `Ketik *0* untuk kembali ke menu utama`;
    
    return message;
}

// Format tunjangan untuk total tahunan
function formatTunjanganAnnual(dataArray, tahun) {
    if (!dataArray || dataArray.length === 0) {
        return `❌ *DATA TIDAK DITEMUKAN*\n\nData untuk tahun ${tahun} belum tersedia dalam sistem.\n\nKetik *0* untuk kembali ke menu utama.`;
    }
    
    let message = `📊 *RINGKASAN POTONGAN TAHUNAN*\n\n`;
    message += `NIP: ${dataArray[0].nip}\n`;
    message += `No. Rekening: ****${dataArray[0].noRekening}\n`;
    message += `Tahun: ${tahun}\n`;
    message += `Periode: ${dataArray.length} bulan (${dataArray.length < 12 ? 'data tersedia' : 'lengkap'})\n\n`;
    
    const totalPerKategori = {};
    
    dataArray.forEach(data => {
        Object.keys(data.potongan).forEach(nama => {
            if (!totalPerKategori[nama]) {
                totalPerKategori[nama] = 0;
            }
            totalPerKategori[nama] += data.potongan[nama];
        });
    });
    
    message += `*Total Per Kategori:*\n`;
    let grandTotal = 0;
    let index = 1;
    
    Object.keys(totalPerKategori).forEach(nama => {
        const nilai = totalPerKategori[nama];
        message += `${index}. ${nama}: ${formatCurrency(nilai)}\n`;
        grandTotal += nilai;
        index++;
    });
    
    message += `\n💰 *TOTAL POTONGAN ${tahun}: ${formatCurrency(grandTotal)}*\n\n`;
    
    const rataRata = Math.round(grandTotal / dataArray.length);
    message += `━━━━━━━━━━━━━━━━━━\n`;
    message += `Rata-rata per bulan: ${formatCurrency(rataRata)}\n\n`;
    
    if (dataArray.length < 12) {
        message += `📋 *Bulan tersedia:* `;
        const bulanList = dataArray.map(d => getBulanName(d.bulan)).join(', ');
        message += `${bulanList}\n\n`;
    }
    
    message += `💡 *Info:*\n`;
    message += `Untuk detail per bulan, gunakan:\n`;
    message += `- Opsi 1: Lihat 1 Bulan Tahun Sekarang\n`;
    message += `- Opsi 2: Lihat Periode Bulan\n\n`;
    
    message += `Ketik *0* untuk kembali ke menu utama`;
    
    return message;
}

function formatPerjalanan(data) {
    const currentYear = new Date().getFullYear();
    const displayYear = data.tahun || currentYear;
    
    let statusText = data.status;
    
    return `✈️ *INFORMASI PERJALANAN DINAS*\n\n` +
           `ID CS: ${data.idCS}\n` +
           `Status: ${statusText}\n` +
           `💰 Nominal: ${formatCurrency(data.nominal)}\n\n` +
           `Ketik *0* untuk kembali ke menu utama`;
}

// ==================== MESSAGE CONSTANTS ====================

const HELP_MESSAGE = `📖 *PANDUAN PENGGUNAAN SIKU*

Selamat datang di Sistem Informasi Keuangan (SIKU) Perwakilan BPKP Provinsi Sumatera Barat.

*MENU UTAMA*
Ketik salah satu: *menu*, *halo*, *hai*, *hi*, *hy*, *tes*, *start*, *mulai*

*LAYANAN TERSEDIA*

1. Informasi Potongan Tunjangan Kinerja
   - Pilih jenis pencarian
   - Masukkan NIP (18 digit)
   - Masukkan 4 digit terakhir No. Rekening
   - Lihat rincian potongan
   
   ℹ️ Catatan: Sistem hanya menampilkan potongan yang memiliki nilai (lebih dari Rp 0). Jika suatu jenis potongan bernilai Rp 0 atau kosong, maka tidak akan ditampilkan dalam hasil pencarian.

2. Informasi Perjalanan Dinas
   - Masukkan ID CS (BISMA)
   - Format: 6 digit - 1 digit
   - Contoh: 195722-1

*TIPS PENGGUNAAN*
- Ketik *0* untuk kembali ke menu sebelumnya
- Ketik *menu* untuk ke menu utama
- Ketik *help* untuk panduan ini
- Ketik *riwayat* untuk melihat riwayat query hari ini

💬 *BANTUAN LANGSUNG*
Anda juga dapat mengirim pesan bebas di chat ini untuk berkomunikasi langsung dengan Tim Keuangan BPKP. Pesan Anda akan diterima oleh petugas kami. Mohon menunggu balasan dari tim kami.

Bagian Keuangan
Perwakilan BPKP Provinsi Sumatera Barat
Jl. Bypass KM 14, Aie Pacah, Sungai Sapih, Kuranji, Padang
Telp: +62 751 462777

Ketik *menu* untuk memulai.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━
SIKU v1.0 | Feb 2026 | A.M.R`;

const MENU_MESSAGE = `📋 *MENU UTAMA SIKU*

Silakan pilih layanan yang Anda butuhkan:

1. Informasi Potongan Tunjangan Kinerja
2. Informasi Perjalanan Dinas

💡 Ketik angka (1 atau 2) untuk memilih
Ketik *help* untuk panduan lengkap
Ketik *riwayat* untuk melihat riwayat query`;

const TUNJANGAN_SUBMENU = `📊 *INFORMASI POTONGAN TUNJANGAN KINERJA*

Pilih jenis pencarian:

1. Lihat 1 Bulan Tahun Sekarang
2. Lihat Periode Bulan
3. Lihat Total Tahunan

ℹ️ Catatan: Hanya potongan dengan nilai > Rp 0 yang akan ditampilkan

Ketik *0* untuk kembali ke menu utama`;

const YEAR_SELECTION_MESSAGE = `📅 *PILIH TAHUN DATA*

1. 2025
2. 2026
3. 2027
4. 2028
5. 2029
6. 2030

Silakan pilih tahun yang ingin Anda lihat
Ketik *0* untuk kembali`;

const WELCOME_MESSAGE = `👋 Selamat datang di SIKU - Sistem Informasi Keuangan Perwakilan BPKP Provinsi Sumatera Barat.

Ketik *menu* untuk melihat layanan yang tersedia.
Ketik *help* untuk panduan lengkap.`;

// ==================== MESSAGE HANDLER ====================

async function handleMessage(sock, msg, sessions) {
    const from = msg.key.remoteJid;
    const userNumber = from.split('@')[0];
    const messageText = msg.message?.conversation || msg.message?.extendedTextMessage?.text || '';
    const text = messageText.toLowerCase().trim();

    // Initialize user session if not exists
    if (!sessions[from]) {
        sessions[from] = { 
            state: 'idle',
            lastActivity: Date.now()
        };
        console.log(`[INFO] 👤 New user session: ${userNumber.slice(-4)}`);
    } else {
        sessions[from].lastActivity = Date.now();
    }

    const session = sessions[from];
    
    console.log(`[INFO] 📊 User ${userNumber.slice(-4)} | State: ${session.state} | Command: ${text.substring(0, 15)}`);

    // Log free text messages for live chat monitoring by staff
    if (!isBotCommand(text) && session.state === 'idle') {
        console.log(`[LIVE CHAT] 💬 User ${userNumber.slice(-4)} → Free text message (bot silent, awaiting staff response)`);
        console.log(`[LIVE CHAT] Message: "${messageText}"`);
    }

    // Handle stats command (HIDDEN - only for admin)
    if (text === 'stats' || text === 'statistik' || text === 'status') {
        const cacheStats = getCacheStats();
        const queueStats = getQueueStats();
        const activeUsers = Object.keys(sessions).length;
        
        const message = `📊 *STATISTIK SISTEM SIKU*\n\n` +
                       `👥 *Users:* ${activeUsers} active sessions\n\n` +
                       `💾 *Cache:*\n` +
                       `- Hits: ${cacheStats.hits}\n` +
                       `- Misses: ${cacheStats.misses}\n` +
                       `- Hit Rate: ${cacheStats.hitRate}\n` +
                       `- Size: ${cacheStats.size}/${cacheStats.maxSize}\n` +
                       `- TTL: ${CACHE_CONFIG.TTL/1000} detik\n\n` +
                       `⚙️ *Request Queue:*\n` +
                       `- Queue Size: ${queueStats.queueSize}\n` +
                       `- Active: ${queueStats.activeRequests}/${REQUEST_QUEUE.maxConcurrent}\n` +
                       `- Success Rate: ${queueStats.successRate}\n\n` +
                       `✅ Sistem berjalan optimal!`;
        
        await sock.sendMessage(from, { text: message });
        return;
    }

    // Handle 0 (back to menu)
    if (text === '0') {
        sessions[from] = { 
            state: 'idle',
            lastActivity: Date.now()
        };
        console.log(`[ACTION] ⬅️ User ${userNumber.slice(-4)} → Back to menu`);
        await sock.sendMessage(from, { text: MENU_MESSAGE });
        return;
    }

    // Handle help
    if (text === 'help' || text === 'bantuan') {
        console.log(`[ACTION] ❓ User ${userNumber.slice(-4)} → Help requested`);
        await sock.sendMessage(from, { text: HELP_MESSAGE });
        return;
    }

    // Handle menu command
    if (text === 'menu') {
        sessions[from] = { 
            state: 'idle',
            lastActivity: Date.now()
        };
        console.log(`[ACTION] 🏠 User ${userNumber.slice(-4)} → Menu main`);
        await sock.sendMessage(from, { text: MENU_MESSAGE });
        return;
    }

    // Handle riwayat
    if (text === 'riwayat' || text === 'history') {
        const todayHistory = getTodayHistory(userNumber);
        
        if (todayHistory.length === 0) {
            await sock.sendMessage(from, { 
                text: `📜 *RIWAYAT QUERY HARI INI*\n\nBelum ada query hari ini.\n\nKetik *menu* untuk memulai query baru.` 
            });
            return;
        }

        const today = new Date();
        const dateStr = `${today.getDate()} ${getBulanName((today.getMonth() + 1).toString())} ${today.getFullYear()}`;
        
        let message = `📜 *RIWAYAT QUERY HARI INI*\nTanggal: ${dateStr}\n\n`;
        
        todayHistory.forEach((query, index) => {
            const time = new Date(query.timestamp).toLocaleTimeString('id-ID', { 
                hour: '2-digit', 
                minute: '2-digit' 
            });
            const elapsed = getTimeElapsed(query.timestamp);
            
            message += `${index + 1}. ${time} WIB (${elapsed})\n`;
            
            if (query.type === 'tunjangan') {
                if (query.queryType === 'single') {
                    const displayYear = new Date().getFullYear();
                    message += `   📊 Tunjangan ${getBulanName(query.bulan)} ${displayYear}\n`;
                    message += `   NIP: ${query.nip}\n`;
                } else if (query.queryType === 'range') {
                    const displayYear = new Date().getFullYear();
                    message += `   📊 Tunjangan Periode ${displayYear}\n`;
                    message += `   ${getBulanName(query.bulanAwal)} - ${getBulanName(query.bulanAkhir)}\n`;
                    message += `   NIP: ${query.nip}\n`;
                } else if (query.queryType === 'annual') {
                    message += `   📊 Tunjangan Tahunan ${query.tahun}\n`;
                    message += `   NIP: ${query.nip}\n`;
                }
                if (query.total) message += `   Total: ${formatCurrency(query.total)}\n`;
            } else {
                message += `   ✈️ Perjalanan Dinas\n`;
                message += `   ID CS: ${query.idCS}\n`;
                if (query.nominal) message += `   Nominal: ${formatCurrency(query.nominal)}\n`;
            }
            message += '\n';
        });
        
        message += `💡 Total query hari ini: ${todayHistory.length}\n\n`;
        message += `Ketik *ulangi* untuk mengulangi query terakhir`;
        
        await sock.sendMessage(from, { text: message });
        return;
    }

    // Handle ulangi
    if (text === 'ulangi' || text === 'repeat') {
        const history = loadHistory();
        const userHistory = history[userNumber] || [];
        
        if (userHistory.length === 0) {
            await sock.sendMessage(from, { text: '❌ Tidak ada riwayat query untuk diulangi.\n\nKetik *menu* untuk memulai!' });
            return;
        }
        
        const lastQuery = userHistory[0];
        
        if (lastQuery.type === 'tunjangan') {
            session.state = 'awaiting_nip';
            session.menu = '1';
            session.submenu = lastQuery.queryType === 'single' ? '1' : (lastQuery.queryType === 'range' ? '2' : '3');
            
            if (lastQuery.queryType === 'single') {
                session.bulan = lastQuery.bulan;
                await sock.sendMessage(from, { 
                    text: `🔄 Mengulangi query terakhir:\n- Bulan: ${getBulanName(lastQuery.bulan)}\n\nSilakan masukkan NIP Anda (18 digit).` 
                });
            } else if (lastQuery.queryType === 'range') {
                session.bulanAwal = lastQuery.bulanAwal;
                session.bulanAkhir = lastQuery.bulanAkhir;
                await sock.sendMessage(from, { 
                    text: `🔄 Mengulangi query terakhir:\n- Periode: ${getBulanName(lastQuery.bulanAwal)} - ${getBulanName(lastQuery.bulanAkhir)}\n\nSilakan masukkan NIP Anda (18 digit).` 
                });
            } else {
                session.tahun = lastQuery.tahun;
                await sock.sendMessage(from, { 
                    text: `🔄 Mengulangi query terakhir:\n- Total Tahunan ${lastQuery.tahun}\n\nSilakan masukkan NIP Anda (18 digit).` 
                });
            }
        } else {
            session.state = 'awaiting_idcs';
            session.menu = '2';
            await sock.sendMessage(from, { 
                text: `🔄 Mengulangi query terakhir:\n- Perjalanan Dinas\n\nSilakan masukkan ID CS (format: 6digit-1digit).` 
            });
        }
        return;
    }

    // State machine
    switch (session.state) {
        case 'idle':
            if (text === '1' || text === '2') {
                session.menu = text;
                if (text === '1') {
                    session.state = 'awaiting_submenu';
                    await sock.sendMessage(from, { text: TUNJANGAN_SUBMENU });
                } else {
                    session.state = 'awaiting_idcs';
                    await sock.sendMessage(from, { text: '✈️ *INFORMASI PERJALANAN DINAS*\n\nSilakan masukkan ID CS\nFormat: 6 digit - 1 digit\nContoh: 195722-1' });
                }
            } else {
                const welcomeTriggers = ['halo', 'hi', 'hy', 'hai', 'tes', 'start', 'mulai'];
                
                if (welcomeTriggers.includes(text)) {
                    console.log(`[ACTION] 👋 User ${userNumber.slice(-4)} → Welcome trigger: ${text}`);
                    await sock.sendMessage(from, { text: WELCOME_MESSAGE });
                } else {
                    console.log(`[LIVE CHAT] 💬 User ${userNumber.slice(-4)} → Free text (awaiting staff response)`);
                    console.log(`[LIVE CHAT] Message: "${messageText}"`);
                    
                    const liveChatMessage = `Terima kasih atas pesan Anda. Pesan Anda telah diterima oleh Tim Keuangan BPKP. Mohon menunggu balasan dari petugas kami.\n\nJika ingin menggunakan layanan otomatis SIKU, ketik *menu*.`;
                    await sock.sendMessage(from, { text: liveChatMessage });
                }
            }
            break;

        case 'awaiting_submenu':
            if (text === '1' || text === '2' || text === '3') {
                session.submenu = text;
                
                if (text === '1') {
                    session.state = 'awaiting_bulan';
                    await sock.sendMessage(from, { text: '📅 *Silakan pilih bulan (1-12):*\n\n1 = Januari      7 = Juli\n2 = Februari     8 = Agustus\n3 = Maret        9 = September\n4 = April        10 = Oktober\n5 = Mei          11 = November\n6 = Juni         12 = Desember' });
                } else if (text === '2') {
                    session.state = 'awaiting_bulan_range';
                    await sock.sendMessage(from, { text: '📅 *Masukkan rentang bulan*\n\nContoh: *1-3* (Januari-Maret)\n\nFormat: [bulan awal]-[bulan akhir]' });
                } else {
                    session.state = 'awaiting_year';
                    await sock.sendMessage(from, { text: YEAR_SELECTION_MESSAGE });
                }
            } else {
                await sock.sendMessage(from, { text: '❌ Pilihan tidak valid. Ketik 1, 2, atau 3.\n\n' + TUNJANGAN_SUBMENU });
            }
            break;

        case 'awaiting_year':
            const yearMap = { '1': 2025, '2': 2026, '3': 2027, '4': 2028, '5': 2029, '6': 2030 };
            const selectedYear = yearMap[text];
            
            if (selectedYear) {
                const dataAvailable = await checkYearDataAvailability(selectedYear);
                
                if (dataAvailable) {
                    session.tahun = selectedYear;
                    session.state = 'awaiting_nip';
                    await sock.sendMessage(from, { text: 'Silakan masukkan NIP Anda (18 digit):' });
                } else {
                    await sock.sendMessage(from, { 
                        text: `❌ *DATA BELUM TERSEDIA*\n\n` +
                              `Data untuk tahun ${selectedYear} belum tersedia dalam sistem.\n\n` +
                              `Saat ini hanya tersedia data untuk tahun ${new Date().getFullYear()}.\n\n` +
                              `Ketik *0* untuk kembali ke menu utama.`
                    });
                    session.state = 'awaiting_submenu';
                }
            } else {
                await sock.sendMessage(from, { text: '❌ Pilihan tidak valid.\n\n' + YEAR_SELECTION_MESSAGE });
            }
            break;

        case 'awaiting_bulan':
            const bulan = parseInt(text);
            if (bulan >= 1 && bulan <= 12) {
                session.bulan = bulan.toString();
                session.state = 'awaiting_nip';
                await sock.sendMessage(from, { text: 'Silakan masukkan NIP Anda (18 digit):' });
            } else {
                await sock.sendMessage(from, { text: '❌ Bulan tidak valid. Masukkan angka 1-12.' });
            }
            break;

        case 'awaiting_bulan_range':
            const rangeMatch = text.match(/^(\d+)-(\d+)$/);
            if (rangeMatch) {
                const start = parseInt(rangeMatch[1]);
                const end = parseInt(rangeMatch[2]);
                
                if (start >= 1 && start <= 12 && end >= 1 && end <= 12) {
                    if (end < start) {
                        await sock.sendMessage(from, { text: '❌ Bulan akhir tidak boleh lebih kecil dari bulan awal.\nContoh yang benar: 1-3' });
                    } else {
                        session.bulanAwal = start.toString();
                        session.bulanAkhir = end.toString();
                        session.state = 'awaiting_nip';
                        await sock.sendMessage(from, { text: 'Silakan masukkan NIP Anda (18 digit):' });
                    }
                } else {
                    await sock.sendMessage(from, { text: '❌ Bulan tidak valid. Masukkan angka 1-12.\nContoh: 1-3' });
                }
            } else {
                await sock.sendMessage(from, { text: '❌ Format tidak valid.\nGunakan format: angka-angka\nContoh: 1-3' });
            }
            break;

        case 'awaiting_nip':
            if (/^\d{18}$/.test(text)) {
                session.nip = text;
                session.state = 'awaiting_rekening';
                await sock.sendMessage(from, { text: 'Silakan masukkan 4 digit terakhir No. Rekening Anda:' });
            } else {
                await sock.sendMessage(from, { text: '❌ Format NIP tidak valid.\nNIP harus 18 digit angka.\nContoh: 198505152010011001' });
            }
            break;

        case 'awaiting_rekening':
            if (/^\d{4}$/.test(text)) {
                session.noRekening = text;
                session.state = 'awaiting_confirmation';
                
                let confirmMessage = `📋 *KONFIRMASI DATA*\n\n`;
                
                if (session.submenu === '1') {
                    const currentYear = new Date().getFullYear();
                    confirmMessage += `- Bulan: ${getBulanName(session.bulan)} ${currentYear}\n`;
                } else if (session.submenu === '2') {
                    const currentYear = new Date().getFullYear();
                    confirmMessage += `- Periode: ${getBulanName(session.bulanAwal)} ${currentYear} - ${getBulanName(session.bulanAkhir)} ${currentYear}\n`;
                } else {
                    confirmMessage += `- Total Tahunan ${session.tahun} (12 bulan)\n`;
                }
                
                confirmMessage += `- NIP: ${session.nip}\n`;
                confirmMessage += `- No. Rekening: ****${text}\n\n`;
                confirmMessage += `Apakah data sudah benar?\n`;
                confirmMessage += `Ketik *ya* untuk lanjut\n`;
                confirmMessage += `Ketik *tidak* untuk input ulang`;
                
                await sock.sendMessage(from, { text: confirmMessage });
            } else {
                await sock.sendMessage(from, { text: '❌ Format tidak valid. Masukkan 4 digit angka.\nContoh: 1234' });
            }
            break;

        case 'awaiting_confirmation':
            if (text === 'ya' || text === 'yes') {
                await sock.sendMessage(from, { text: '⏳ Sedang mengambil data...\nMohon tunggu sebentar.' });
                
                try {
                    let data;
                    let message;
                    let historyData = {};
                    
                    if (session.submenu === '1') {
                        data = await getDataTunjangan(session.nip, session.noRekening, session.bulan);
                        historyData = {
                            type: 'tunjangan',
                            queryType: 'single',
                            bulan: session.bulan,
                            nip: session.nip,
                            noRekening: session.noRekening
                        };
                        
                        if (data && Object.keys(data.potongan).length > 0) {
                            message = formatTunjanganSingle(data);
                            let total = 0;
                            Object.values(data.potongan).forEach(nilai => total += nilai);
                            historyData.total = total;
                        }
                    } else if (session.submenu === '2') {
                        data = await getDataTunjanganRange(session.nip, session.noRekening, session.bulanAwal, session.bulanAkhir);
                        historyData = {
                            type: 'tunjangan',
                            queryType: 'range',
                            bulanAwal: session.bulanAwal,
                            bulanAkhir: session.bulanAkhir,
                            nip: session.nip,
                            noRekening: session.noRekening
                        };
                        
                        if (data && data.length > 0) {
                            message = formatTunjanganRange(data);
                            let grandTotal = 0;
                            data.forEach(item => {
                                Object.values(item.potongan).forEach(nilai => grandTotal += nilai);
                            });
                            historyData.total = grandTotal;
                        }
                    } else {
                        data = await getDataTunjanganAnnual(session.nip, session.noRekening, session.tahun);
                        historyData = {
                            type: 'tunjangan',
                            queryType: 'annual',
                            nip: session.nip,
                            noRekening: session.noRekening,
                            tahun: session.tahun
                        };
                        
                        if (data && data.length > 0) {
                            message = formatTunjanganAnnual(data, session.tahun);
                            let grandTotal = 0;
                            data.forEach(item => {
                                Object.values(item.potongan).forEach(nilai => grandTotal += nilai);
                            });
                            historyData.total = grandTotal;
                        }
                    }
                    
                    if (data && (Array.isArray(data) ? data.length > 0 : Object.keys(data.potongan).length > 0)) {
                        await sock.sendMessage(from, { text: message });
                        
                        const queryType = session.submenu === '1' ? 'Single' : session.submenu === '2' ? 'Range' : 'Annual';
                        console.log(`[SUCCESS] ✅ User ${userNumber.slice(-4)} | Tunjangan ${queryType} | NIP: ${session.nip}`);
                        
                        addToHistory(userNumber, historyData);
                        
                        sessions[from] = { 
                            state: 'idle',
                            lastActivity: Date.now()
                        };
                    } else {
                        console.log(`[ERROR] ❌ User ${userNumber.slice(-4)} | Data not found | NIP: ${session.nip}`);
                        await sock.sendMessage(from, { 
                            text: `❌ *DATA TIDAK DITEMUKAN*\n\n` +
                                  `Data dengan NIP ${session.nip} dan No. Rekening ****${session.noRekening} tidak ditemukan dalam sistem.\n\n` +
                                  `*Kemungkinan penyebab:*\n` +
                                  `- NIP salah\n` +
                                  `- No. Rekening salah\n` +
                                  `- Data belum tersedia untuk periode yang diminta\n\n` +
                                  `Hubungi bagian keuangan jika ada ketidaksesuaian data.\n\n` +
                                  `Ketik *menu* untuk mencoba lagi.`
                        });
                        sessions[from] = { 
                            state: 'idle',
                            lastActivity: Date.now()
                        };
                    }
                } catch (error) {
                    console.error(`[ERROR] ⚠️ User ${userNumber.slice(-4)} | Exception: ${error.message}`);
                    await sock.sendMessage(from, { 
                        text: `❌ *TERJADI KESALAHAN*\n\n` +
                              `Sistem sedang mengalami gangguan.\n\n` +
                              `Silakan coba lagi nanti atau hubungi administrator.`
                    });
                    sessions[from] = { 
                        state: 'idle',
                        lastActivity: Date.now()
                    };
                }
            } else if (text === 'tidak' || text === 'no') {
                session.state = 'awaiting_nip';
                await sock.sendMessage(from, { text: 'Silakan masukkan ulang NIP Anda (18 digit):' });
            } else {
                await sock.sendMessage(from, { text: '❌ Pilihan tidak valid. Ketik *ya* atau *tidak*' });
            }
            break;

        case 'awaiting_idcs':
            if (/^\d{6}-\d{1}$/.test(text)) {
                await sock.sendMessage(from, { text: '⏳ Mengecek ID CS...\nMohon tunggu sebentar.' });
                
                try {
                    const checkData = await getDataPerjalanan(text);
                    
                    if (checkData) {
                        session.idCS = text;
                        session.state = 'awaiting_confirmation_perjalanan';
                        
                        let confirmMessage = `📋 *KONFIRMASI DATA*\n\n`;
                        confirmMessage += `- ID CS: ${text}\n\n`;
                        confirmMessage += `Apakah data sudah benar?\n`;
                        confirmMessage += `Ketik *ya* untuk lanjut\n`;
                        confirmMessage += `Ketik *tidak* untuk input ulang`;
                        
                        await sock.sendMessage(from, { text: confirmMessage });
                    } else {
                        console.log(`[ERROR] ❌ User ${userNumber.slice(-4)} | ID CS not found: ${text}`);
                        await sock.sendMessage(from, { 
                            text: `❌ *ID CS TIDAK DITEMUKAN*\n\n` +
                                  `ID CS ${text} tidak ditemukan.\n\n` +
                                  `Silakan cek kembali ID CS Anda atau hubungi bagian keuangan.\n\n` +
                                  `Ketik *0* untuk kembali atau masukkan ID CS lain.`
                        });
                    }
                } catch (error) {
                    console.error(`[ERROR] ⚠️ User ${userNumber.slice(-4)} | Check ID CS Exception: ${error.message}`);
                    await sock.sendMessage(from, { 
                        text: `❌ *TERJADI KESALAHAN*\n\n` +
                              `Sistem sedang mengalami gangguan.\n\n` +
                              `Silakan coba lagi nanti atau hubungi administrator.`
                    });
                    sessions[from] = { 
                        state: 'idle',
                        lastActivity: Date.now()
                    };
                }
            } else {
                await sock.sendMessage(from, { text: '❌ Format tidak valid.\n\nFormat: 6 digit - 1 digit\nContoh: 195722-1' });
            }
            break;

        case 'awaiting_confirmation_perjalanan':
            if (text === 'ya' || text === 'yes') {
                await sock.sendMessage(from, { text: '⏳ Sedang mengambil data...\nMohon tunggu sebentar.' });
                
                try {
                    const data = await getDataPerjalanan(session.idCS);
                    
                    if (data) {
                        const message = formatPerjalanan(data);
                        await sock.sendMessage(from, { text: message });
                        
                        addToHistory(userNumber, {
                            type: 'perjalanan',
                            idCS: session.idCS,
                            nominal: data.nominal,
                            tahun: data.tahun || new Date().getFullYear()
                        });
                        
                        console.log(`[SUCCESS] ✅ User ${userNumber.slice(-4)} | Perjalanan | ID CS: ${session.idCS}`);
                        
                        sessions[from] = { 
                            state: 'idle',
                            lastActivity: Date.now()
                        };
                    } else {
                        console.log(`[ERROR] ❌ User ${userNumber.slice(-4)} | Perjalanan not found | ID CS: ${session.idCS}`);
                        await sock.sendMessage(from, { 
                            text: `❌ *DATA TIDAK DITEMUKAN*\n\n` +
                                  `Data dengan ID CS ${session.idCS} tidak ditemukan dalam sistem.\n\n` +
                                  `*Kemungkinan penyebab:*\n` +
                                  `- ID CS salah\n` +
                                  `- Data belum tersedia\n\n` +
                                  `Hubungi bagian keuangan jika ada ketidaksesuaian data.\n\n` +
                                  `Ketik *menu* untuk mencoba lagi.`
                        });
                        sessions[from] = { 
                            state: 'idle',
                            lastActivity: Date.now()
                        };
                    }
                } catch (error) {
                    console.error(`[ERROR] ⚠️ User ${userNumber.slice(-4)} | Perjalanan Exception: ${error.message}`);
                    await sock.sendMessage(from, { 
                        text: `❌ *TERJADI KESALAHAN*\n\n` +
                              `Sistem sedang mengalami gangguan.\n\n` +
                              `Silakan coba lagi nanti atau hubungi administrator.`
                    });
                    sessions[from] = { 
                        state: 'idle',
                        lastActivity: Date.now()
                    };
                }
            } else if (text === 'tidak' || text === 'no') {
                session.state = 'awaiting_idcs';
                await sock.sendMessage(from, { text: '✈️ Silakan masukkan ulang ID CS (format: 6digit-1digit):' });
            } else {
                await sock.sendMessage(from, { text: '❌ Pilihan tidak valid. Ketik *ya* atau *tidak*' });
            }
            break;

        default:
            const welcomeTriggers = ['halo', 'hi', 'hy', 'hai', 'tes', 'menu', 'start', 'mulai'];
            
            if (welcomeTriggers.includes(text)) {
                console.log(`[ACTION] 👋 User ${userNumber.slice(-4)} → Welcome trigger: ${text}`);
                await sock.sendMessage(from, { text: WELCOME_MESSAGE });
                sessions[from] = { 
                    state: 'idle',
                    lastActivity: Date.now()
                };
            } else {
                console.log(`[LIVE CHAT] 💬 User ${userNumber.slice(-4)} → Free text (awaiting staff response)`);
                console.log(`[LIVE CHAT] Message: "${messageText}"`);
                
                const liveChatMessage = `Terima kasih atas pesan Anda. Pesan Anda telah diterima oleh Tim Keuangan BPKP. Mohon menunggu balasan dari petugas kami.\n\nJika ingin menggunakan layanan otomatis SIKU, ketik *menu*.`;
                await sock.sendMessage(from, { text: liveChatMessage });
            }
    }
}

// ==================== MAIN BOT ====================

async function startBot() {
    console.log('🚀 Memulai SIKU - Sistem Informasi Keuangan BPKP Sumbar...');
    console.log('📊 DATA SOURCE:');
    console.log(`   • Tunjangan: ${SPREADSHEET_IDS.tunjangan}`);
    console.log(`   • Perjalanan: ${SPREADSHEET_IDS.perjalanan}`);
    console.log('');
    console.log('⚙️ SYSTEM CONFIGURATION:');
    console.log('💾 CACHE:');
    console.log(`   • TTL: ${CACHE_CONFIG.TTL/1000} detik (${CACHE_CONFIG.TTL/60000} menit)`);
    console.log(`   • Max Size: ${CACHE_CONFIG.MAX_SIZE} entries`);
    console.log(`   • Cleanup: tiap ${CACHE_CONFIG.CLEANUP_INTERVAL/1000} detik`);
    console.log('⚙️ REQUEST QUEUE:');
    console.log(`   • Max Concurrent: ${REQUEST_QUEUE.maxConcurrent} requests`);
    console.log(`   • Retry: 3 attempts with 2s delay`);
    console.log('👥 SESSION MANAGEMENT:');
    console.log(`   • Timeout: ${SESSION_CONFIG.timeout/60000} menit`);
    console.log(`   • Cleanup: tiap ${SESSION_CONFIG.cleanupInterval/60000} menit`);
    console.log('');
    console.log('✅ READY!');
    console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
    
    initializeFiles();
    
    const { state, saveCreds } = await useMultiFileAuthState('auth_info_baileys');
    
    const sock = makeWASocket({
        auth: state,
        printQRInTerminal: true,
        logger: pino({ level: 'silent' }),
    });

    const sessions = {};

    // Start session cleanup interval
    setInterval(() => {
        cleanupInactiveSessions(sessions);
    }, SESSION_CONFIG.cleanupInterval);

    sock.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect } = update;
        
        if (connection === 'close') {
            const shouldReconnect = lastDisconnect?.error?.output?.statusCode !== DisconnectReason.loggedOut;
            if (shouldReconnect) {
                console.log('⚠️ Koneksi terputus, reconnecting dalam 5 detik...');
                setTimeout(() => startBot(), 5000);
            } else {
                console.log('❌ Bot logged out.');
            }
        } else if (connection === 'open') {
            console.log('✅ SIKU Bot terhubung!');
            console.log('📱 Bot siap menerima pesan!');
        }
    });

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('messages.upsert', async ({ messages }) => {
        const msg = messages[0];
        if (!msg.message || msg.key.fromMe) return;

        const from = msg.key.remoteJid;
        const userNumber = from.split('@')[0];
        const timestamp = new Date().toLocaleString('id-ID', { 
            year: 'numeric', 
            month: '2-digit', 
            day: '2-digit',
            hour: '2-digit', 
            minute: '2-digit', 
            second: '2-digit' 
        });
        
        const messageText = msg.message?.conversation || msg.message?.extendedTextMessage?.text || '';
        const maskedText = messageText.length > 20 ? messageText.substring(0, 20) + '...' : messageText;
        
        console.log(`[${timestamp}] 📩 User ${userNumber.slice(-4)} → "${maskedText}"`);

        await handleMessage(sock, msg, sessions);
    });
}

// ==================== START ====================

startBot().catch(err => {
    console.error('❌ Error starting bot:', err);
    process.exit(1);
});