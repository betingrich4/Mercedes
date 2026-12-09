/**
 * @file plugins/tools/crm.js
 * Builds and dispatches interactive WhatsApp relay messages for lists, buttons, cards, and media.
 */

import { generateWAMessageFromContent } from '@rexxhayanasi/elaina-baileys'
import { getConfig } from '../../utils/myfunction.js'

const ALLOWED_TYPES = ['list', 'buttons', 'card', 'interactive', 'location', 'contact', 'newsletter', 'order']

const handler = async (m, { conn, args, text, usedPrefix, command }) => {
  const cleanText = (text || '').trim()

  // 1. Guard: display relay guide when arguments are missing.
  if (!cleanText || args.length === 0) {
    return await m.reply(
      `*Pembuat Pesan Relay (CRM)*\n\n` +
      `Buat dan kirim pesan relay WhatsApp khusus (List, Tombol, Kartu Interaktif, Lokasi, Kontak, Newsletter, dan Pesanan).\n\n` +
      `*Format:*\n` +
      `\`${usedPrefix}${command} <tipe> [teks]\`\n\n` +
      `*Tipe Tersedia:*\n` +
      `- \`list\` : Daftar menu interaktif\n` +
      `- \`buttons\` : Tombol balas cepat\n` +
      `- \`card\` / \`interactive\` : Kartu interaktif Native Flow\n` +
      `- \`location\` : Pin lokasi dengan koordinat\n` +
      `- \`contact\` : Kartu kontak VCard\n` +
      `- \`newsletter\` : Pesan dengan metadata saluran\n` +
      `- \`order\` : Pesan pesanan katalog\n\n` +
      `*Contoh:*\n` +
      `\`${usedPrefix}${command} buttons Halo Dunia\``
    )
  }

  // 2. Validate: verify selected relay message type.
  const type = (args[0] || '').toLowerCase()
  const payload = args.slice(1).join(' ').trim()

  if (!ALLOWED_TYPES.includes(type)) {
    return await m.reply(
      `*Tipe Relay Tidak Valid*\n\n` +
      `Tipe \`${type}\` tidak didukung.\n\n` +
      `*Tipe Tersedia:*\n` +
      ALLOWED_TYPES.map((t) => `- \`${t}\``).join('\n') +
      `\n\n*Contoh:*\n` +
      `\`${usedPrefix}${command} list\``
    )
  }

  // 3. Work: construct relay message structure for the requested type.
  const config = getConfig()
  const botName = config.botName || 'Marimo'
  let msgContent = null

  if (type === 'list') {
    msgContent = {
      listMessage: {
        title: `*Daftar Interaktif ${botName}*`,
        description: payload || 'Pilih salah satu menu di bawah ini.',
        buttonText: 'Lihat Pilihan',
        listType: 1,
        sections: [
          {
            title: 'Navigasi Utama',
            rows: [
              { title: 'Menu Utama', rowId: `${usedPrefix}menu`, description: 'Tampilkan semua kategori perintah' },
              { title: 'Statistik Sistem', rowId: `${usedPrefix}stats`, description: 'Lihat performa dan info server' }
            ]
          },
          {
            title: 'Alat Media',
            rows: [
              { title: 'Pembuat Stiker', rowId: `${usedPrefix}sticker`, description: 'Ubah gambar atau video menjadi stiker' },
              { title: 'Buka Sekali Lihat', rowId: `${usedPrefix}rvo`, description: 'Buka kembali pesan sekali lihat' }
            ]
          }
        ]
      }
    }
  } else if (type === 'buttons') {
    msgContent = {
      buttonsMessage: {
        contentText: payload || `Contoh pesan relay dengan tombol balas cepat dari ${botName}.`,
        footerText: `${botName} - Mesin Relay`,
        buttons: [
          { buttonId: `${usedPrefix}menu`, buttonText: { displayText: 'Menu Utama' }, type: 1 },
          { buttonId: `${usedPrefix}stats`, buttonText: { displayText: 'Statistik Sistem' }, type: 1 }
        ],
        headerType: 1
      }
    }
  } else if (type === 'card' || type === 'interactive') {
    msgContent = {
      viewOnceMessage: {
        message: {
          interactiveMessage: {
            body: { text: payload || `Contoh kartu interaktif dari ${botName}.` },
            footer: { text: `${botName} v${config.botVersion || '1.6.5'}` },
            header: {
              title: `*Kartu Interaktif ${botName}*`,
              hasVideoPlayback: false
            },
            nativeFlowMessage: {
              buttons: [
                {
                  name: 'quick_reply',
                  buttonParamsJson: JSON.stringify({
                    display_text: 'Buka Menu',
                    id: `${usedPrefix}menu`
                  })
                },
                {
                  name: 'cta_url',
                  buttonParamsJson: JSON.stringify({
                    display_text: 'Saluran Resmi',
                    url: `https://whatsapp.com/channel/${config.channelID || ''}`
                  })
                }
              ]
            }
          }
        }
      }
    }
  } else if (type === 'location') {
    msgContent = {
      locationMessage: {
        degreesLatitude: -6.2088,
        degreesLongitude: 106.8456,
        name: payload || 'Monumen Nasional (Monas)',
        address: 'Jakarta Pusat, DKI Jakarta, Indonesia'
      }
    }
  } else if (type === 'contact') {
    const contactName = payload || config.ownerName || 'habNoir'
    const contactNum = m.senderNumber || '628138174768'
    const vcard =
      `BEGIN:VCARD\n` +
      `VERSION:3.0\n` +
      `N:${contactName};;;;\n` +
      `FN:${contactName}\n` +
      `ORG:Pengembang ${botName};\n` +
      `TEL;type=CELL;type=VOICE;waid=${contactNum}:${contactNum}\n` +
      `END:VCARD`

    msgContent = {
      contactMessage: {
        displayName: contactName,
        vcard
      }
    }
  } else if (type === 'newsletter') {
    msgContent = {
      extendedTextMessage: {
        text: payload || `Pesan ini diteruskan dengan metadata saluran resmi ${botName}.`,
        contextInfo: {
          isForwarded: true,
          forwardingScore: 9999,
          forwardedNewsletterMessageInfo: {
            newsletterJid: config.channelID || '120363429995207955@newsletter',
            newsletterName: `${botName} - Resmi`,
            serverMessageId: 1
          }
        }
      }
    }
  } else if (type === 'order') {
    msgContent = {
      orderMessage: {
        orderId: `ORD-${Date.now()}`,
        thumbnail: Buffer.alloc(0),
        itemCount: 1,
        status: 1,
        surface: 1,
        message: payload || `Contoh pesan pesanan katalog ${botName}.`,
        orderTitle: `Layanan ${botName}`,
        sellerJid: conn.user.id,
        totalAmount1000: 50000000,
        totalCurrencyCode: 'IDR'
      }
    }
  }

  const generatedMsg = generateWAMessageFromContent(m.chat, msgContent, { quoted: m, userJid: conn.user.id })

  // 4. Deliver: relay constructed message to the target chat.
  return await conn.relayMessage(m.chat, generatedMsg.message, { messageId: generatedMsg.key.id })
}

handler.help = ['createrelay <tipe> [teks]']
handler.tags = ['tools']
handler.command = ['createrelay', 'relaymsg']

export default handler
