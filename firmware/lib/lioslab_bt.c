/* Bluetooth under lioslab.
 *
 * The controller in the ESP32, C3 and S3 is closed hardware and firmware that
 * the emulator does not model. This file sits between it and the host stack
 * (Bluedroid or NimBLE): on the emulator, HCI packets go to the emulated
 * controller; on a real chip everything goes to the real one, so the same
 * image runs on both.
 *
 * Compile it into the program and link with lioslab_bt.flags.
 */
#include "sdkconfig.h"
#if defined(CONFIG_BT_ENABLED) && (defined(CONFIG_IDF_TARGET_ESP32) || defined(CONFIG_IDF_TARGET_ESP32C3) || defined(CONFIG_IDF_TARGET_ESP32S3))
#include <stdbool.h>
#include <stdint.h>
#include <stdlib.h>
#include "esp_bt.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"

#ifdef CONFIG_IDF_TARGET_ESP32
#define LIO_BASE 0x3FF72000
#else
#define LIO_BASE 0x60032000
#endif
#define LIO_ID (*(volatile uint32_t *)LIO_BASE)
#define LIO_DATA (*(volatile uint32_t *)(LIO_BASE + 4))

static const esp_vhci_host_callback_t *callbacks;
static esp_bt_controller_status_t state = ESP_BT_CONTROLLER_STATUS_IDLE;
static TaskHandle_t task;

static bool emulated(void) {
  return LIO_ID == 0x4C494F42;
}

/* Packets from the controller, in the context of a task as on the chip. */
/* The task's name also tells the bench that the image has this file. */
static void receiver(void *unused) {
  static uint8_t packet[1100];
  for (;;) {
    uint32_t v = LIO_DATA;
    if (!(v & 0x100)) {
      vTaskDelay(1);
      continue;
    }
    unsigned n = 0, need = 3;
    for (;;) {
      if (v & 0x100) {
        if (n < sizeof packet) packet[n] = v;
        n++;
        if (n == 3 && packet[0] == 4) need = 3 + packet[2];
        if (n == 3 && packet[0] == 2) need = 5;
        if (n == 5 && packet[0] == 2) need = 5 + packet[3] + (packet[4] << 8);
      }
      if (n >= need) break;
      v = LIO_DATA;
    }
    if (n <= sizeof packet && callbacks) callbacks->notify_host_recv(packet, n);
  }
}

esp_err_t __real_esp_bt_controller_init(esp_bt_controller_config_t *cfg);
esp_err_t __wrap_esp_bt_controller_init(esp_bt_controller_config_t *cfg) {
  if (!emulated()) return __real_esp_bt_controller_init(cfg);
  if (state != ESP_BT_CONTROLLER_STATUS_IDLE) return ESP_ERR_INVALID_STATE;
  state = ESP_BT_CONTROLLER_STATUS_INITED;
  return ESP_OK;
}

esp_err_t __real_esp_bt_controller_deinit(void);
esp_err_t __wrap_esp_bt_controller_deinit(void) {
  if (!emulated()) return __real_esp_bt_controller_deinit();
  if (state != ESP_BT_CONTROLLER_STATUS_INITED) return ESP_ERR_INVALID_STATE;
  state = ESP_BT_CONTROLLER_STATUS_IDLE;
  return ESP_OK;
}

esp_err_t __real_esp_bt_controller_enable(esp_bt_mode_t mode);
esp_err_t __wrap_esp_bt_controller_enable(esp_bt_mode_t mode) {
  if (!emulated()) return __real_esp_bt_controller_enable(mode);
  if (state != ESP_BT_CONTROLLER_STATUS_INITED) return ESP_ERR_INVALID_STATE;
  if (!task && xTaskCreatePinnedToCore(receiver, "lioslab_bt", 4096, NULL, configMAX_PRIORITIES - 3, &task, 0) != pdPASS) return ESP_ERR_NO_MEM;
  state = ESP_BT_CONTROLLER_STATUS_ENABLED;
  return ESP_OK;
}

esp_err_t __real_esp_bt_controller_disable(void);
esp_err_t __wrap_esp_bt_controller_disable(void) {
  if (!emulated()) return __real_esp_bt_controller_disable();
  if (state != ESP_BT_CONTROLLER_STATUS_ENABLED) return ESP_ERR_INVALID_STATE;
  if (task) vTaskDelete(task);
  task = NULL;
  state = ESP_BT_CONTROLLER_STATUS_INITED;
  return ESP_OK;
}

esp_bt_controller_status_t __real_esp_bt_controller_get_status(void);
esp_bt_controller_status_t __wrap_esp_bt_controller_get_status(void) {
  return emulated() ? state : __real_esp_bt_controller_get_status();
}

esp_err_t __real_esp_vhci_host_register_callback(const esp_vhci_host_callback_t *cb);
esp_err_t __wrap_esp_vhci_host_register_callback(const esp_vhci_host_callback_t *cb) {
  if (!emulated()) return __real_esp_vhci_host_register_callback(cb);
  callbacks = cb;
  return ESP_OK;
}

bool __real_esp_vhci_host_check_send_available(void);
bool __wrap_esp_vhci_host_check_send_available(void) {
  return emulated() ? state == ESP_BT_CONTROLLER_STATUS_ENABLED : __real_esp_vhci_host_check_send_available();
}

void __real_esp_vhci_host_send_packet(uint8_t *data, uint16_t len);
void __wrap_esp_vhci_host_send_packet(uint8_t *data, uint16_t len) {
  if (!emulated()) {
    __real_esp_vhci_host_send_packet(data, len);
    return;
  }
  static portMUX_TYPE lock = portMUX_INITIALIZER_UNLOCKED;
  portENTER_CRITICAL(&lock);
  while (len--) LIO_DATA = *data++;
  portEXIT_CRITICAL(&lock);
  if (callbacks) callbacks->notify_host_send_available();
}

esp_err_t __real_esp_bt_sleep_enable(void);
esp_err_t __wrap_esp_bt_sleep_enable(void) {
  return emulated() ? ESP_OK : __real_esp_bt_sleep_enable();
}

esp_err_t __real_esp_bt_sleep_disable(void);
esp_err_t __wrap_esp_bt_sleep_disable(void) {
  return emulated() ? ESP_OK : __real_esp_bt_sleep_disable();
}

static esp_power_level_t power = ESP_PWR_LVL_P3;
esp_err_t __real_esp_ble_tx_power_set(esp_ble_power_type_t type, esp_power_level_t level);
esp_err_t __wrap_esp_ble_tx_power_set(esp_ble_power_type_t type, esp_power_level_t level) {
  if (!emulated()) return __real_esp_ble_tx_power_set(type, level);
  power = level;
  return ESP_OK;
}

esp_power_level_t __real_esp_ble_tx_power_get(esp_ble_power_type_t type);
esp_power_level_t __wrap_esp_ble_tx_power_get(esp_ble_power_type_t type) {
  return emulated() ? power : __real_esp_ble_tx_power_get(type);
}

#endif
