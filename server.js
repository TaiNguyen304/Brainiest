const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');

const app = express();
const server = http.createServer(app);

// Cấu hình Socket.io cho phép kết nối chéo
const io = new Server(server, {
    cors: {
        origin: "*",
        methods: ["GET", "POST"]
    }
});

// Lưu trữ cơ sở dữ liệu tạm thời trong bộ nhớ RAM thay thế Firebase
const rooms = {}; 

// ==========================================
// 1. ĐỊNH TUYẾN CHÍNH XÁC THEO YÊU CẦU ĐUÔI TÊN FILE
// ==========================================

// Trang chủ mặc định là Thí sinh
app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'Contestant.html'));
});

// Truy cập theo dạng ngắn gọn không cần đuôi .html
app.get('/host', (req, res) => {
    res.sendFile(path.join(__dirname, 'Controller.html'));
});

app.get('/view', (req, res) => {
    res.sendFile(path.join(__dirname, 'Viewer.html'));
});

// GIẢI QUYẾT YÊU CẦU: Cho phép chạy trực tiếp các link có đuôi file .html
app.get('/:filename.html', (req, res) => {
    const filename = req.params.filename;
    const allowedFiles = ['Contestant', 'Controller', 'Viewer'];
    
    if (allowedFiles.includes(filename)) {
        res.sendFile(path.join(__dirname, `${filename}.html`));
    } else {
        res.status(404).send('Không tìm thấy trang yêu cầu!');
    }
});

// Cung cấp các file static (âm thanh, hình ảnh, font, css nếu có)
app.use(express.static(__dirname));

// ==========================================
// 2. LOGIC ĐỒNG BỘ REALTIME (SOCKET.IO)
// ==========================================
io.on('connection', (socket) => {
    console.log(`Thiết bị kết nối: ${socket.id}`);

    // --- Host tạo phòng ---
    socket.on('createRoom', ({ roomCode }) => {
        rooms[roomCode] = {
            status: 'idle',
            currentQuestion: null,
            contestants: {},
            resetCommand: false
        };
        socket.join(roomCode);
        socket.roomCode = roomCode;
        socket.role = 'host';
        socket.emit('roomCreated', { success: true, roomCode });
        console.log(`Phòng ${roomCode} đã được tạo bởi Host.`);
    });

    // --- Đăng nhập và vào phòng ---
    socket.on('joinRoom', ({ roomCode, name, role }, callback) => {
        const room = rooms[roomCode];
        if (!room) {
            return callback({ success: false, message: 'Phòng thi không tồn tại!' });
        }
        if (room.status === 'ended' && role !== 'host') {
            return callback({ success: false, message: 'Phòng thi đã kết thúc!' });
        }

        socket.join(roomCode);
        socket.roomCode = roomCode;
        socket.role = role;

        if (role === 'contestant') {
            // Khởi tạo định danh dựa trên tên thí sinh
            const contestantId = name.replace(/\s+/g, '_').toLowerCase() + '_' + socket.id.substring(0, 4);
            socket.contestantId = contestantId;
            
            room.contestants[contestantId] = {
                id: contestantId,
                name: name,
                progress: 0,
                time: 0,
                status: 'waiting', // waiting, doing, submitted
                score: 0
            };

            callback({ success: true, contestantId });
            io.to(roomCode).emit('contestantsUpdated', room.contestants);
            
            // Đồng bộ trạng thái hiện tại của phòng cho thí sinh vừa vào muộn
            socket.emit('gameStateChanged', { status: room.status });
            if (room.currentQuestion) {
                socket.emit('questionReceived', room.currentQuestion);
            }
        } else if (role === 'viewer') {
            socket.contestantId = 'viewer_' + socket.id.substring(0, 4);
            callback({ success: true });
            // Đồng bộ dữ liệu hiện tại ngay lập tức cho viewer
            socket.emit('roomStateForViewer', {
                status: room.status,
                currentQuestion: room.currentQuestion,
                contestants: room.contestants
            });
        }
    });

    // --- Điều khiển trạng thái game (Bắt đầu tính giờ, Kết thúc...) ---
    socket.on('updateGameState', ({ roomCode, status }) => {
        if (rooms[roomCode]) {
            rooms[roomCode].status = status;
            io.to(roomCode).emit('gameStateChanged', { status });
            console.log(`Phòng ${roomCode} đổi trạng thái sang: ${status}`);
        }
    });

    // --- Gửi câu hỏi mới từ Host ---
    socket.on('sendQuestion', ({ roomCode, question }) => {
        const room = rooms[roomCode];
        if (room) {
            room.currentQuestion = question;
            // Reset trạng thái tiến trình của tất cả các thí sinh cho câu hỏi mới
            Object.keys(room.contestants).forEach(id => {
                room.contestants[id].progress = 0;
                room.contestants[id].time = 0;
                room.contestants[id].status = 'doing';
            });
            
            io.to(roomCode).emit('questionReceived', question);
            io.to(roomCode).emit('contestantsUpdated', room.contestants);
        }
    });

    // --- Thí sinh cập nhật tiến trình làm bài (Giai mã điện thoại / Ghép đôi) ---
    socket.on('updateProgress', ({ roomCode, contestantId, progress, time, status, score }) => {
        const room = rooms[roomCode];
        if (room && room.contestants[contestantId]) {
            if (progress !== undefined) room.contestants[contestantId].progress = progress;
            if (time !== undefined) room.contestants[contestantId].time = time;
            if (status !== undefined) room.contestants[contestantId].status = status;
            if (score !== undefined) room.contestants[contestantId].score = score;

            io.to(roomCode).emit('contestantsUpdated', room.contestants);
        }
    });

    // --- Xóa dữ liệu cũ / Reset Command ---
    socket.on('resetData', ({ roomCode }) => {
        const room = rooms[roomCode];
        if (room) {
            room.currentQuestion = null;
            Object.keys(room.contestants).forEach(id => {
                room.contestants[id].progress = 0;
                room.contestants[id].time = 0;
                room.contestants[id].status = 'waiting';
                room.contestants[id].score = 0;
            });
            io.to(roomCode).emit('resetCommandReceived');
            io.to(roomCode).emit('contestantsUpdated', room.contestants);
        }
    });

    // --- Host kích thí sinh ra khỏi phòng ---
    socket.on('kickContestant', ({ roomCode, contestantId }) => {
        if (rooms[roomCode] && rooms[roomCode].contestants[contestantId]) {
            delete rooms[roomCode].contestants[contestantId];
            io.to(roomCode).emit('contestantKickedOut', { contestantId });
            io.to(roomCode).emit('contestantsUpdated', rooms[roomCode].contestants);
        }
    });

    // --- Xóa phòng thi ---
    socket.on('deleteRoom', ({ roomCode }) => {
        if (rooms[roomCode]) {
            delete rooms[roomCode];
            io.to(roomCode).emit('roomDeleted');
            console.log(`Phòng ${roomCode} đã bị hủy.`);
        }
    });

    // --- Xử lý khi ngắt kết nối bỗng dưng ---
    socket.on('disconnect', () => {
        if (socket.roomCode && socket.contestantId && rooms[socket.roomCode]) {
            const room = rooms[socket.roomCode];
            if (room.contestants[socket.contestantId]) {
                // Đổi trạng thái hiển thị ngắt kết nối tạm thời hoặc giữ nguyên dữ liệu
                io.to(socket.roomCode).emit('contestantsUpdated', room.contestants);
            }
        }
    });
});

// Lắng nghe cổng môi trường của Render hoặc mặc định là 3000
const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
    console.log(`Server đang chạy trên port: ${PORT}`);
});