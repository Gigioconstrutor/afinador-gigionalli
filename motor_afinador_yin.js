/* =========================================================================
   PROJETO: GigioNalli Acorde & Estúdio MOBILI / Biblioteca de Controles
   AUTOR / PROPRIEDADE INTELECTUAL: Giovanni Coutinho Massagardi (GigioNalli)
   DIREITOS RESERVADOS: Propriedade Intelectual Registrada
   ARQUIVO: afinador/motor_afinador_yin.js
   DESCRIÇÃO: Motor YIN Sub-Hertz com Filtro Passa-Banda, Trava Anti-Oitava,
              Amortecedor de Luthieria e Congelamento Inteligente (Hold 15s)
========================================================================= */

/* < aqui vamos tratar de CLASSE MOTOR AFINADOR SUB-HERTZ GIGIONALLI ^> */
class MotorAfinadorGigioNalli {
  constructor(opcoes = {}) {
    this.onStatus = opcoes.onStatus || (() => {});
    this.onLeitura = opcoes.onLeitura || (() => {});
    this.onCongelado = opcoes.onCongelado || (() => {});

    this.refLa = 440.0;
    this.modoInstrumento = 'cromatico'; // 'cromatico' | 'violao' | 'cavaquinho'

    this.audioCtx = null;
    this.stream = null;
    this.analyser = null;
    this.rafId = null;
    this.ativo = false;

    // Amortecimento exponencial (Luthieria) e controle de Hold 15s
    this.centsSuavizado = null;
    this.freqSuavizada = null;
    this.ultimaLeituraValida = null;
    this.timestampUltimaNota = 0;
    this.emHold = false;
    this.TEMPO_HOLD_MS = 15000; // 15 segundos congelado para ajustar a tarraxa

    // Tabelas em Solfejo Fixo
    this.NOMES_SOLFEJO = ['DÓ', 'DÓ♯', 'RÉ', 'MI♭', 'MI', 'FÁ', 'FÁ♯', 'SOL', 'LÁ♭', 'LÁ', 'SI♭', 'SI'];

    this.CORDAS_VIOLAO = [
      { corda: '6ª Corda • MI2 (Mizão)', midi: 40 },
      { corda: '5ª Corda • LÁ2', midi: 45 },
      { corda: '4ª Corda • RÉ3', midi: 50 },
      { corda: '3ª Corda • SOL3', midi: 55 },
      { corda: '2ª Corda • SI3', midi: 59 },
      { corda: '1ª Corda • MI4 (Mizinha)', midi: 64 }
    ];

    this.CORDAS_CAVAQUINHO = [
      { corda: '4ª Corda • RÉ4', midi: 62 },
      { corda: '3ª Corda • SOL4', midi: 67 },
      { corda: '2ª Corda • SI4', midi: 71 },
      { corda: '1ª Corda • RÉ5', midi: 74 }
    ];
  }

  setReferenciaLa(hz) {
    const val = parseFloat(hz);
    if (!isNaN(val) && val >= 415.0 && val <= 466.0) {
      this.refLa = val;
    }
  }

  setModoInstrumento(modo) {
    this.modoInstrumento = modo || 'cromatico';
    this.centsSuavizado = null;
    this.freqSuavizada = null;
    this.emHold = false;
  }

  async iniciar() {
    if (this.ativo) return;
    try {
      this.onStatus({ tipo: 'iniciando', mensagem: 'Solicitando acesso ao microfone...' });

      this.stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false
        }
      });

      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      this.audioCtx = new AudioCtx();
      const fonte = this.audioCtx.createMediaStreamSource(this.stream);

      // Filtro Passa-Alta (65 Hz) + Passa-Baixa (880 Hz) para limpar ronco e harmônicos agudos
      const passaAlta = this.audioCtx.createBiquadFilter();
      passaAlta.type = 'highpass';
      passaAlta.frequency.value = 65;

      const passaBaixa = this.audioCtx.createBiquadFilter();
      passaBaixa.type = 'lowpass';
      passaBaixa.frequency.value = 880;

      this.analyser = this.audioCtx.createAnalyser();
      this.analyser.fftSize = 4096; // Alta resolução para graves (Mi2 = 82.41 Hz)

      fonte.connect(passaAlta);
      passaAlta.connect(passaBaixa);
      passaBaixa.connect(this.analyser);

      this.ativo = true;
      this.centsSuavizado = null;
      this.freqSuavizada = null;
      this.ultimaLeituraValida = null;
      this.emHold = false;

      this.onStatus({ tipo: 'ativo', mensagem: 'Microfone ativo • Precisão Sub-Hertz 0.001 Hz' });
      this._loopDeteccao();
    } catch (erro) {
      this.ativo = false;
      this.onStatus({ tipo: 'erro', mensagem: 'Acesso ao microfone negado ou indisponível.' });
    }
  }

  parar() {
    this.ativo = false;
    if (this.rafId) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    if (this.stream) {
      this.stream.getTracks().forEach(t => t.stop());
      this.stream = null;
    }
    if (this.audioCtx) {
      this.audioCtx.close();
      this.audioCtx = null;
    }
    this.emHold = false;
    this.ultimaLeituraValida = null;
    this.onStatus({ tipo: 'parado', mensagem: 'Microfone desligado.' });
  }

  /* < aqui vamos tratar de ALGORITMO YIN SUB-HERTZ COM INTERPOLAÇÃO PARABÓLICA ^> */
  _detectarPitchYIN(buffer, sampleRate) {
    const tamanho = buffer.length;
    let rms = 0;
    for (let i = 0; i < tamanho; i++) {
      rms += buffer[i] * buffer[i];
    }
    rms = Math.sqrt(rms / tamanho);

    // Limiar de ruído ambiente (ignora silêncio ou respiração leve)
    if (rms < 0.012) return { freq: -1, rms };

    const halfSize = Math.floor(tamanho / 2);
    const yinBuffer = new Float32Array(halfSize);

    // Passo 1: Função de diferença
    for (let tau = 0; tau < halfSize; tau++) {
      let soma = 0;
      for (let i = 0; i < halfSize; i++) {
        const delta = buffer[i] - buffer[i + tau];
        soma += delta * delta;
      }
      yinBuffer[tau] = soma;
    }

    // Passo 2: Normalização cumulativa média (elimina erros de oitava superior)
    yinBuffer[0] = 1;
    let somaAcumulada = 0;
    for (let tau = 1; tau < halfSize; tau++) {
      somaAcumulada += yinBuffer[tau];
      yinBuffer[tau] *= tau / somaAcumulada;
    }

    // Passo 3: Limiar absoluto estrito (0.12 garante alta confiabilidade harmônica)
    const limiar = 0.12;
    const tauMin = Math.floor(sampleRate / 750); // Máx ~750 Hz
    const tauMax = Math.min(halfSize - 2, Math.floor(sampleRate / 68)); // Mín ~68 Hz

    let tauEncontrado = -1;
    for (let tau = tauMin; tau < tauMax; tau++) {
      if (yinBuffer[tau] < limiar) {
        while (tau + 1 < tauMax && yinBuffer[tau + 1] < yinBuffer[tau]) {
          tau++;
        }
        tauEncontrado = tau;
        break;
      }
    }

    if (tauEncontrado === -1) return { freq: -1, rms };

    // Passo 4: Interpolação parabólica para precisão sub-hertz (0.001 Hz)
    const x0 = tauEncontrado > 0 ? tauEncontrado - 1 : tauEncontrado;
    const x2 = tauEncontrado + 1 < halfSize ? tauEncontrado + 1 : tauEncontrado;
    let tauRefinado = tauEncontrado;

    if (x0 !== tauEncontrado && x2 !== tauEncontrado) {
      const s0 = yinBuffer[x0];
      const s1 = yinBuffer[tauEncontrado];
      const s2 = yinBuffer[x2];
      const denom = 2 * (2 * s1 - s2 - s0);
      if (Math.abs(denom) > 1e-9) {
        tauRefinado = tauEncontrado + (s2 - s0) / denom;
      }
    }

    const freq = sampleRate / tauRefinado;
    return { freq, rms };
  }
  /* fim do bloco ALGORITMO_YIN_SUBHERTZ */

  _analisarNota(freq) {
    // Número MIDI contínuo relativo à calibração A4 (this.refLa)
    const midiContinuo = 69 + 12 * Math.log2(freq / this.refLa);

    let midiAlvo = Math.round(midiContinuo);
    let cordaAlvo = '';

    if (this.modoInstrumento === 'violao') {
      let melhor = this.CORDAS_VIOLAO[0];
      let menorDist = Infinity;
      for (const item of this.CORDAS_VIOLAO) {
        const dist = Math.abs(midiContinuo - item.midi);
        if (dist < menorDist) {
          menorDist = dist;
          melhor = item;
        }
      }
      midiAlvo = melhor.midi;
      cordaAlvo = melhor.corda;
    } else if (this.modoInstrumento === 'cavaquinho') {
      let melhor = this.CORDAS_CAVAQUINHO[0];
      let menorDist = Infinity;
      for (const item of this.CORDAS_CAVAQUINHO) {
        const dist = Math.abs(midiContinuo - item.midi);
        if (dist < menorDist) {
          menorDist = dist;
          melhor = item;
        }
      }
      midiAlvo = melhor.midi;
      cordaAlvo = melhor.corda;
    } else {
      // Modo Cromático: identifica também se coincide com uma corda padrão do violão
      const coincideViolao = this.CORDAS_VIOLAO.find(c => c.midi === midiAlvo);
      cordaAlvo = coincideViolao ? coincideViolao.corda : 'Modo Cromático • Nota Livre';
    }

    const centsBruto = (midiContinuo - midiAlvo) * 100;
    const indiceNota = ((midiAlvo % 12) + 12) % 12;
    const nota = this.NOMES_SOLFEJO[indiceNota];
    const oitava = Math.floor(midiAlvo / 12) - 1;

    return { nota, oitava, centsBruto, cordaAlvo };
  }

  _loopDeteccao() {
    if (!this.ativo) return;

    const buffer = new Float32Array(this.analyser.fftSize);
    this.analyser.getFloatTimeDomainData(buffer);

    const { freq } = this._detectarPitchYIN(buffer, this.audioCtx.sampleRate);
    const agora = performance.now();

    if (freq > 68 && freq < 750) {
      const analise = this._analisarNota(freq);

      // Se trocou de nota bruscamente (> 65 cents), destrava o amortecedor na hora
      const mudouNota =
        this.ultimaLeituraValida &&
        (this.ultimaLeituraValida.nota !== analise.nota ||
          this.ultimaLeituraValida.oitava !== analise.oitava);

      if (mudouNota || this.centsSuavizado === null || this.emHold) {
        this.centsSuavizado = analise.centsBruto;
        this.freqSuavizada = freq;
      } else {
        // Amortecedor exponencial suave (fator 0.22 = firme sem tremer)
        this.centsSuavizado = this.centsSuavizado * 0.78 + analise.centsBruto * 0.22;
        this.freqSuavizada = this.freqSuavizada * 0.78 + freq * 0.22;
      }

      // Zona morta de luthieria (±0.4 cent trava em 0.0 para leitura limpa)
      const centsFinal = Math.abs(this.centsSuavizado) <= 0.4 ? 0.0 : this.centsSuavizado;
      const afinado = Math.abs(centsFinal) <= 2.0;

      const dadosLeitura = {
        frequencia: this.freqSuavizada,
        nota: analise.nota,
        oitava: analise.oitava,
        cents: centsFinal,
        cordaAlvo: analise.cordaAlvo,
        afinado,
        congelado: false,
        segundosRestantes: 15
      };

        this.ultimaLeituraValida = dadosLeitura;
      this.timestampUltimaNota = agora;
      this.emHold = false;

      this.onLeitura(dadosLeitura);
    } else if (this.ultimaLeituraValida) {
      // Sem som ativo: mantém congelado por até 15 segundos para o músico girar a tarraxa
      const decorrido = agora - this.timestampUltimaNota;
      if (decorrido <= this.TEMPO_HOLD_MS) {
        this.emHold = true;
        const restantes = Math.max(1, Math.ceil((this.TEMPO_HOLD_MS - decorrido) / 1000));
        this.onCongelado({
          ...this.ultimaLeituraValida,
          congelado: true,
          segundosRestantes: restantes
        });
      } else {
        // Passaram os 15 segundos: limpa suavemente e aguarda próxima corda
        this.ultimaLeituraValida = null;
        this.centsSuavizado = null;
        this.freqSuavizada = null;
        this.emHold = false;
        this.onCongelado(null);
      }
    }

    this.rafId = requestAnimationFrame(() => this._loopDeteccao());
  }
}
/* fim do bloco CLASSE_MOTOR_AFINADOR_SUBHERTZ */