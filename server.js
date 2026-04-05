const express = require('express');
const { v4: uuidv4 } = require('uuid');
const { exec } = require('child_process');
const fs = require('fs');
const path = require('path');
const axios = require('axios');
const { promisify } = require('util');
const execPromise = promisify(exec);

const app = express();
const PORT = process.env.PORT || 8080;
const TEMP_DIR = '/tmp/video_jobs';

// Убедимся, что папка существует
if (!fs.existsSync(TEMP_DIR)) fs.mkdirSync(TEMP_DIR, { recursive: true });

app.use(express.json({ limit: '50mb' }));

// Хранилище заданий: { jobId: { status, result, error, progress } }
const jobs = {};

// Функция скачивания файла
async function downloadFile(url, destPath) {
  const writer = fs.createWriteStream(destPath);
  const response = await axios({
    method: 'get',
    url: url,
    responseType: 'stream',
  });
  response.data.pipe(writer);
  return new Promise((resolve, reject) => {
    writer.on('finish', resolve);
    writer.on('error', reject);
  });
}

// Функция обработки видео (запускается в фоне)
async function processVideo(jobId, payload) {
  const { video_url, voice_url, music_url } = payload;
  const job = jobs[jobId];
  try {
    job.status = 'downloading';
    job.progress = 10;

    // Скачиваем файлы во временные пути
    const videoPath = path.join(TEMP_DIR, `${jobId}_video.mp4`);
    const voicePath = voice_url ? path.join(TEMP_DIR, `${jobId}_voice.mp3`) : null;
    const musicPath = music_url ? path.join(TEMP_DIR, `${jobId}_music.mp3`) : null;
    const outputPath = path.join(TEMP_DIR, `${jobId}_output.mp4`);

    await downloadFile(video_url, videoPath);
    if (voicePath) await downloadFile(voice_url, voicePath);
    if (musicPath) await downloadFile(music_url, musicPath);

    job.progress = 40;
    job.status = 'processing';

    // Строим команду FFmpeg
    let ffmpegCmd = `ffmpeg -i "${videoPath}"`;
    if (voicePath) ffmpegCmd += ` -i "${voicePath}"`;
    if (musicPath) ffmpegCmd += ` -i "${musicPath}"`;
    ffmpegCmd += ` -c:v copy -c:a aac`;

    if (voicePath && musicPath) {
      // Смешиваем голос (громко) и музыку (тихо)
      ffmpegCmd += ` -filter_complex "[1:a]volume=1.0[voice];[2:a]volume=0.3[music];[voice][music]amix=inputs=2:duration=longest[aout]" -map 0:v:0 -map "[aout]"`;
    } else if (voicePath) {
      ffmpegCmd += ` -map 0:v:0 -map 1:a:0`;
    } else if (musicPath) {
      ffmpegCmd += ` -map 0:v:0 -map 1:a:0`;
    } else {
      ffmpegCmd += ` -an`;
    }
    ffmpegCmd += ` -shortest -y "${outputPath}"`;

    await execPromise(ffmpegCmd);
    job.progress = 90;
    job.status = 'uploading';

    // Читаем готовый файл и кодируем в base64 или просто сохраняем ссылку
    const videoBuffer = fs.readFileSync(outputPath);
    const base64 = videoBuffer.toString('base64');

    // Очищаем временные файлы
    fs.unlinkSync(videoPath);
    if (voicePath) fs.unlinkSync(voicePath);
    if (musicPath) fs.unlinkSync(musicPath);
    fs.unlinkSync(outputPath);

    job.status = 'completed';
    job.progress = 100;
    job.result = base64; // можно также сохранить файл на диск и отдавать ссылку
  } catch (err) {
    console.error(`Job ${jobId} failed:`, err);
    job.status = 'failed';
    job.error = err.message;
  }
}

// Эндпоинт для создания задания
app.post('/render', (req, res) => {
  const { video_url, voice_url, music_url } = req.body;
  if (!video_url) {
    return res.status(400).json({ error: 'video_url is required' });
  }
  const jobId = uuidv4();
  jobs[jobId] = {
    status: 'pending',
    progress: 0,
    created_at: Date.now(),
  };
  // Запускаем обработку в фоне
  setImmediate(() => processVideo(jobId, { video_url, voice_url, music_url }));
  res.json({ jobId });
});

// Эндпоинт для проверки статуса
app.get('/status/:jobId', (req, res) => {
  const job = jobs[req.params.jobId];
  if (!job) {
    return res.status(404).json({ error: 'Job not found' });
  }
  res.json({
    status: job.status,
    progress: job.progress,
    result: job.result || null,
    error: job.error || null,
  });
});

// Эндпоинт для получения готового видео (если хотим бинарный файл)
app.get('/download/:jobId', (req, res) => {
  const job = jobs[req.params.jobId];
  if (!job || job.status !== 'completed' || !job.result) {
    return res.status(404).json({ error: 'Video not ready' });
  }
  const buffer = Buffer.from(job.result, 'base64');
  res.setHeader('Content-Type', 'video/mp4');
  res.setHeader('Content-Disposition', `attachment; filename="video_${req.params.jobId}.mp4"`);
  res.send(buffer);
});

// Запуск сервера
app.listen(PORT, () => {
  console.log(`Async video server running on port ${PORT}`);
});